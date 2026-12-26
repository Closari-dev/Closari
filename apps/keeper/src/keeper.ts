import { chain as launch, type leftOut, settlement, steps } from "@closari/core";
import {
  type AlertSink,
  byView,
  type Contracts,
  changeBps,
  connect,
  createAlerts,
  createHeartbeat,
  discoverContracts,
  jsonLogger,
  type Logger,
  leftOutOf,
  rawGetLogs,
  safeErrorText,
  TICK_FAIL_ALERT,
} from "@closari/service";
import { type Address, formatUnits } from "viem";
import { type Backoff, claimBackoffs, nextBackoff, pruneQueueBackoff } from "./backoff.ts";
import { assertChain, type KeeperConfig, MOCK_CHAIN_ID, reserveOf } from "./config.ts";
import { Discovery } from "./discovery.ts";
import { type ExecResult, Executor } from "./executor.ts";
import { MockRounds } from "./mock-rounds.ts";
import {
  GAP_ALERT,
  type Head,
  type Heads,
  RpcWatch,
  runMonitor,
  STALE_AFTER_S,
} from "./monitor.ts";
import { OldDays } from "./old-days.ts";
import { Payouts } from "./payouts.ts";
import {
  type Action,
  actionKey,
  ESSENTIAL,
  heldBack,
  nextFirstSeen,
  type PlannerMemory,
  plan,
  plannableKeys,
  planPayouts,
  queueFloor,
  runOrder,
} from "./planner.ts";
import { dayKey, LOOKBACK_DAYS, newCache, type Snapshot, takeSnapshot } from "./snapshot.ts";
import { Stocks } from "./stocks.ts";
import { StuckActions, waitsForFeeds } from "./stuck.ts";
import { DAY, isEarlyClose, State, utcDay } from "./time.ts";

/** A tick starts no second action, and waits for no receipt, after this long: settleClose is tried again after at most
 *  two minutes, which holds for every token only while no tick is held up by the others. What is left waits for the next
 *  tick, which starts seconds later and plans anew. One due action is taken even when reading alone took longer: else a
 *  slow node would stop the keeper for good. */
export const TICK_BUDGET_MS = 60_000;
/** That one action may wait this long for its receipt. */
const ONE_ACTION_MS = 10_000;
/** No good tick for this long: the keeper is not doing its work, whatever the reason. */
const STALLED_AFTER_MS = 300_000;
/** While all is well the two RPCs are compared this often. */
const COMPARE_EVERY_MS = 60_000;
/** A tick waits this long for the event logs. After that it settles with what is known, and the read goes on. */
export const SYNC_WAIT_MS = 10_000;

export type KeeperOptions = {
  rounds?: MockRounds;
  log?: Logger;
  alerts?: AlertSink;
  tickBudgetMs?: number;
  syncWaitMs?: number;
  /** How long an RPC has to name its newest block (default 3 s). */
  headTimeoutMs?: number;
  /** The wall clock in milliseconds (default Date.now). */
  now?: () => number;
  /** The known ex-days (default those of the chain, from @closari/core). */
  exDays?: readonly steps.ExDay[];
  /** The days that are left out (default those of the chain, from @closari/core). */
  leftOut?: leftOut.LeftOutLists;
  /** Stands in for fetch in the calls to HEARTBEAT_URL. */
  heartbeatFetch?: typeof fetch;
};
export type TickReport = { now: number; block: bigint; planned: Action[]; results: ExecResult[] };
export type Keeper = {
  address: Address;
  contracts: Contracts;
  /** Throws when a part of it failed, after the rest has run. */
  tick(): Promise<TickReport>;
  /** Alerts when no tick has succeeded on a current block for five minutes. main.ts calls it on a timer of its own, so that
   *  a tick that never comes back is noticed too. */
  watch(): void;
  /** Runs one action against a fresh snapshot (tests: duplicate settlements). */
  execute(a: Action): Promise<ExecResult>;
  gasReport(): Record<string, { count: number; max: string; mean: string }>;
  /** The number of entries in each thing kept between ticks. */
  memory(): Record<string, number>;
};

/** For the alert, in our own words: what a node or a contract writes can be long, and can be anything. */
const whyNotSettled = (r: ExecResult): string => {
  if (r.noRound) return "its price feed has no round at or before the bell, or does not answer";
  const name = /^\w+/.exec(r.errorName ?? "")?.[0];
  if (!name) return "the settlement could not be sent";
  // "Error" alone is a revert with a text; RpcRequestError, TimeoutError and their like are the node's.
  return name !== "Error" && name.endsWith("Error")
    ? `the node did not take the settlement (${name})`
    : `the settlement is refused (${name})`;
};

export async function createKeeper(cfg: KeeperConfig, opts: KeeperOptions = {}): Promise<Keeper> {
  const log = opts.log ?? jsonLogger();
  const alerts = opts.alerts ?? createAlerts({ log, webhooks: cfg.alertWebhooks });
  const beat = createHeartbeat({
    url: cfg.heartbeatUrl,
    parts: ["tick"],
    log,
    fetch: opts.heartbeatFetch,
  });
  const budgetMs = opts.tickBudgetMs ?? TICK_BUDGET_MS;
  const syncWaitMs = opts.syncWaitMs ?? SYNC_WAIT_MS;
  const clients = await connect(cfg, { headTimeoutMs: opts.headTimeoutMs });
  assertChain({ ...cfg, mockRounds: cfg.mockRounds || opts.rounds !== undefined }, clients.chainId);
  const contracts = await discoverContracts(clients.client, cfg.factory);
  const rounds = opts.rounds ?? (cfg.mockRounds ? new MockRounds() : null);
  const executor = new Executor({ clients, contracts, rounds, log, alerts, cfg });
  const stocks = new Stocks({
    client: clients.client,
    chainId: clients.chainId,
    allowList: contracts.allowList,
    log,
    alerts,
  });
  await stocks.start(cfg.tokens ?? []);
  const discovery = new Discovery(contracts, cfg.startBlock ?? 0n, {
    stockToken: (t) => stocks.known.get(t),
    watched: cfg.tokens,
    maxAddresses: cfg.logAddressesMax,
    getLogs: rawGetLogs(clients.client),
    initialSpan: cfg.logChunkBlocks,
    log,
  });
  const cache = newCache();
  const payouts = new Payouts({ client: clients.client, contracts, discovery, cfg, log });
  const backoff = new Map<string, Backoff>();
  const stuck = new StuckActions(alerts);
  const watch = new RpcWatch(alerts);
  const old = new OldDays();
  /** By dayKey: why the last listDay was refused. */
  const refusals = new Map<string, string>();
  /** By dayKey: why the last try to settle the day failed. */
  const closeRefusals = new Map<string, string>();
  /** Days whose single tie is in the log. They leave the snapshot after LOOKBACK_DAYS, so this grows by a few keys a month. */
  const oneTies = new Set<string>();
  /** Days that are left out for good, and were logged as such. */
  const heldFor = new Set<string>();
  /** The changes of a multiplier that were told. A block can be read more than once. */
  const multipliersTold = new Set<string>();
  /** Days whose wait for the feeds was logged. */
  const waited = new Set<number>();
  const doneDays = new Set<string>();
  const gas = new Map<string, { count: number; max: bigint; total: bigint }>();
  const address = clients.account.address;
  const wall = opts.now ?? Date.now;
  /** anvil's clock is whatever a test sets it to. */
  const keepsTime = clients.chainId !== MOCK_CHAIN_ID;
  const rules = { ...cfg, reserveWei: reserveOf(cfg, clients.chainId) };
  let lastGood = wall();
  let payoutKeys: string[] = [];
  let earlyCloseSaid = "";
  let treasuryDay = -1;
  let firstSeen = new Map<string, number>();
  /** The head of the earliest tick. */
  let history: bigint | null = null;
  /** The result of a transaction that landed after its tick, until a snapshot is there to record it with. */
  let landed: ExecResult | null = null;

  /** Block times are read once per tick. */
  const blockTimes = () => {
    const known = new Map<bigint, Promise<number>>();
    return (bn: bigint) => {
      const t =
        known.get(bn) ??
        clients.client.getBlock({ blockNumber: bn }).then((b) => Number(b.timestamp));
      known.set(bn, t);
      return t;
    };
  };
  /** When both RPCs were last compared, and whether nothing was wrong then. */
  let compared = { at: Number.NEGATIVE_INFINITY, well: false };
  /** The RPC to leave alone in this tick. Both are asked and compared; while all is well with a primary that knows the
   *  present, only once a minute, because the second one's quota may be small. */
  const chooseRpc = async (): Promise<Heads> => {
    const { pair } = clients;
    const seconds = keepsTime ? Math.floor(wall() / 1_000) : null;
    if (pair && seconds !== null && compared.well && wall() - compared.at < COMPARE_EVERY_MS) {
      const said = await Promise.all([pair.primary.getChainId(), pair.primary.getBlock()]).catch(
        () => null,
      );
      if (
        said?.[0] === clients.chainId &&
        Math.abs(seconds - Number(said[1].timestamp)) < GAP_ALERT
      ) {
        pair.avoid(null);
        return undefined;
      }
    }
    const heads = await readHeads();
    const avoid = watch.check(heads, seconds);
    pair?.avoid(avoid);
    const answered = (h: unknown) => h !== null && h !== "otherChain";
    compared = {
      at: wall(),
      well: avoid === null && answered(heads?.primary) && answered(heads?.secondary),
    };
    return heads;
  };
  const readHeads = async (): Promise<Heads> => {
    const { pair } = clients;
    if (!pair) return undefined;
    const read = async (which: "primary" | "secondary"): Promise<Head | null | "otherChain"> => {
      const said = await Promise.all([pair[which].getChainId(), pair[which].getBlock()]).catch(
        () => null,
      );
      const right = said?.[0] === clients.chainId;
      // One that was silent has to name its chain before it is used.
      pair.proven(which, right);
      return said && (right ? said[1] : "otherChain");
    };
    const [primary, secondary] = await Promise.all([read("primary"), read("secondary")]);
    return { primary, secondary };
  };
  /** Whether a head is of the present. Says so when it is not. */
  const isFresh = (head: Head): boolean => {
    const age = Math.floor(wall() / 1_000) - Number(head.timestamp);
    if (!keepsTime || age <= STALE_AFTER_S) {
      alerts.resolve("headStale", null);
      return true;
    }
    alerts.raise("headStale", null, "the newest block the keeper can see is old", {
      block: head.number,
      seconds: age,
    });
    return false;
  };
  const snapshotAt = (
    head: { number: bigint; timestamp: bigint },
    skipDays: ReadonlySet<string> = doneDays,
  ) =>
    takeSnapshot(
      {
        client: clients.client,
        contracts,
        keeper: address,
        discovery,
        cfg,
        cache,
        skipDays,
        oldDays: old.found.values(),
        exDays: byView(opts.exDays ?? steps.exDaysOf(clients.chainId), stocks.known),
        stocks: stocks.known,
        leftOut: opts.leftOut ?? leftOutOf(clients.chainId),
      },
      head,
    );

  const setBackoff = (key: string, next: Backoff | null) => {
    if (next) backoff.set(key, next);
    else backoff.delete(key);
  };

  const record = (a: Action, r: ExecResult, s: Snapshot) => {
    const now = s.now;
    const key = actionKey(a);
    // Not known yet: resume() has the result in a later tick.
    if (r.status !== "pending") {
      const day =
        a.kind === "settleClose"
          ? s.days.find((d) => d.token === a.token && d.dayId === a.dayId)
          : undefined;
      const settleEnd = day && day.closeTs + settlement.SETTLE_WINDOW;
      setBackoff(key, nextBackoff(a, r, backoff.get(key), now, s.pool, settleEnd));
      // claimMany: a deferral backs off that account (claimKey), a payment clears it (spec §5.7).
      for (const [k, v] of claimBackoffs(a, r, backoff, now)) setBackoff(k, v);
      stuck.record(a, r, s);
      const reopens = waitsForFeeds(a, r, now);
      if (reopens !== null && a.kind === "listDay" && !waited.has(a.dayId)) {
        waited.add(a.dayId);
        log("info", "the feeds rest, and the next listing waits for them", {
          dayId: a.dayId,
          reopens: new Date(reopens * 1_000).toISOString(),
        });
      }
      if (a.kind === "settleClose" && r.status !== "sent")
        closeRefusals.set(dayKey(a.token, a.dayId), whyNotSettled(r));
      if (a.kind === "listDay" && r.status !== "sent")
        refusals.set(dayKey(a.token, a.dayId), r.errorName ?? r.error ?? r.status);
    }
    if (r.status === "sent" && r.gasUsed !== undefined) {
      const g = gas.get(a.kind) ?? { count: 0, max: 0n, total: 0n };
      gas.set(a.kind, {
        count: g.count + 1,
        max: r.gasUsed > g.max ? r.gasUsed : g.max,
        total: g.total + r.gasUsed,
      });
    }
    if (r.status === "sent" && a.kind === "claimTreasury") treasuryDay = utcDay(now);
    const level =
      r.status === "sent"
        ? "info"
        : r.status === "skipped"
          ? "debug"
          : r.status === "retry" || r.status === "pending"
            ? "warn"
            : "error";
    log(level, `${a.kind} ${r.status}`, {
      action: a,
      hash: r.hash,
      gasUsed: r.gasUsed,
      error: r.error,
      errorName: r.errorName,
      deferred: r.deferred,
      deferredAccounts: r.deferredAccounts,
    });
  };

  /** Says once for each day why it is left out. */
  const sayHeldBack = (s: Snapshot) => {
    for (const { token, dayId, step, hold } of heldBack(s, rules)) {
      if (hold?.by === "leftOut" && !heldFor.has(`${token}:${dayId}`)) {
        heldFor.add(`${token}:${dayId}`);
        // The monitor asks the guardian for the skip (daySkipNeeded).
        log("info", "the day is not listed: it is on the list of days that are left out", {
          token,
          dayId,
          ...hold.day,
        });
      }
      if (hold?.by === "feed")
        alerts.raise(
          "dayHeldBack",
          `${token}:${dayId}:feed`,
          "the keeper does not list this day yet: the stock token's multiplier has changed and the price feed has written no round since",
          { token, dayId, changedAt: hold.at, changeBps: hold.changeBps },
          { once: true },
        );
      if (!step) continue;
      const why =
        step.by === "token"
          ? { by: step.by, effectiveAt: step.effectiveAt }
          : {
              by: step.by,
              ticker: step.exDay.ticker,
              exDay: step.exDay.day,
              kind: step.exDay.kind,
            };
      const fired = alerts.raise(
        "dayHeldBack",
        `${token}:${dayId}`,
        "the keeper does not list this day yet: a dividend or split step of the stock is still to come, and anybody else can list the day before it",
        { token, dayId, ...why },
        { once: true },
      );
      if (fired) log("info", "the day waits for the stock's step", { token, dayId, ...why });
    }
  };

  /** A change of a multiplier since the keeper started, by the token's own event. */
  const sayMultipliers = (since: bigint) => {
    for (const [token, all] of discovery.multiplierSteps)
      for (const step of all) {
        const key = `${token}:${step.block}`;
        if (step.block <= since || multipliersTold.has(key)) continue;
        multipliersTold.add(key);
        alerts.raise(
          "multiplierChanged",
          key,
          "a stock token's multiplier has changed: a day that was listed before it is not what it was",
          {
            token,
            from: formatUnits(step.from, 18),
            to: formatUnits(step.to, 18),
            changeBps: changeBps(step.from, step.to),
            at: new Date(step.at * 1_000).toISOString(),
            block: step.block,
          },
          { once: true },
        );
      }
  };

  /** Reads the event logs as far as they come in time. Returns whether all of them up to `head` are known. */
  const syncLogs = async (head: bigint): Promise<boolean> => {
    const synced = await discovery.sync(head, syncWaitMs);
    if (discovery.failures >= TICK_FAIL_ALERT)
      alerts.raise("logSyncFailed", null, "the keeper cannot read the event logs", {
        cursor: discovery.cursor,
        failures: discovery.failures,
        error: safeErrorText(discovery.failure),
      });
    else if (discovery.failures === 0 && synced) alerts.resolve("logSyncFailed", null);
    return synced;
  };

  /** The wallet holds more than what is kept for settling. Asked before each payment: a tick can send hundreds. Without
   *  an answer nothing is paid. */
  const leastFor = (a: Action) =>
    a.kind === "processQueue" ? queueFloor(rules.reserveWei) : rules.reserveWei;
  const canPay = (a: Action) =>
    clients.client.getBalance({ address }).then(
      (balance) => balance >= leastFor(a),
      () => false,
    );

  type Done = { planned: Action[]; results: ExecResult[] };
  /** Claims wait, because the wallet is down to what it keeps for settling. */
  let claimsWait = false;
  const runOne = async (a: Action, s: Snapshot, deadline: number, done: Done) => {
    // canPay asks what is there; this also counts what the transaction itself may take.
    const keep = ESSENTIAL.has(a.kind) ? undefined : leastFor(a);
    const r = await executor.run(a, s, deadline, keep);
    if (!r.reserve) record(a, r, s);
    done.results.push(r);
    return r;
  };

  /** Plans on the snapshot and runs the plan while there is time, but always one action. Returns whether it got to the
   *  end of it. */
  const act = async (s: Snapshot, deadline: number, done: Done): Promise<boolean> => {
    // A queue no-op waits only while the pool is unchanged (spec §5.5).
    pruneQueueBackoff(backoff, s.pool);
    const mem: PlannerMemory = {
      backoffUntil: new Map([...backoff].map(([k, v]) => [k, v.until])),
      treasuryDay,
      firstSeen,
    };
    // The hot spare's delay runs from when an action first became plannable (spec §2, hot spare).
    const due = plannableKeys(s, rules, mem);
    firstSeen = nextFirstSeen(firstSeen, due, s.now);
    stuck.keep([...due, ...payoutKeys]);
    done.planned = runOrder(
      plan(s, rules, { ...mem, firstSeen }),
      (key) => backoff.get(key)?.attempts ?? 0,
    );
    for (const [i, a] of done.planned.entries()) {
      // Behind a transaction without a receipt a second one would only queue.
      if (executor.busy || (i > 0 && Date.now() >= deadline)) {
        log("warn", "the tick ends before its plan does", {
          left: done.planned.length - i,
          why: executor.busy ? "a transaction is in flight" : "out of time",
        });
        return false;
      }
      if (!ESSENTIAL.has(a.kind) && !(await canPay(a))) continue;
      let r = await runOne(a, s, Math.max(deadline, Date.now() + ONE_ACTION_MS), done);
      // A long queue goes on in further batches, as long as each is processed whole.
      if (a.kind !== "processQueue") continue;
      let left = s.pool.queued;
      while (r.status === "sent" && r.processed && r.processed === r.asked) {
        left -= r.processed;
        if (left <= 0 || Date.now() >= deadline || !(await canPay(a))) break;
        const maxItems = Math.min(cfg.maxQueueItems, left);
        r = await runOne({ ...a, maxItems }, s, deadline, done);
      }
    }
    return !executor.busy;
  };

  /** Pays traders and refused withdrawals, once everything else in the tick is done. The spare leaves that to the
   *  primary. */
  const pay = async (s: Snapshot, deadline: number, done: Done) => {
    payoutKeys = [];
    if (cfg.actionDelaySeconds > 0 || s.balance < rules.reserveWei) return;
    const waits = (key: string) => (backoff.get(key)?.until ?? 0) > s.now;
    const planned = planPayouts(await payouts.read(s, waits, deadline), cfg);
    payoutKeys = planned.map(actionKey);
    claimsWait = false;
    for (const a of planned) {
      if (waits(actionKey(a))) continue;
      if (executor.busy || Date.now() >= deadline || !(await canPay(a))) return;
      done.planned.push(a);
      const r = await runOne(a, s, deadline, done);
      if (r.reserve) {
        claimsWait = true;
        return;
      }
      if (a.kind !== "claimMany" || r.status !== "sent") continue;
      const refused = new Set(r.deferredAccounts?.map((x) => x.toLowerCase()));
      payouts.markPaid(
        a.market,
        // Only as many as the batch had room for: the rest is asked again in the next tick.
        a.accounts.slice(0, r.asked).filter((x) => !refused.has(x.toLowerCase())),
      );
    }
  };

  /** LIST_EARLY_CLOSE=false is a choice, not a fault: one line a day says which session is left out, and nobody is paged. */
  const noteEarlyClose = (s: Snapshot) => {
    const c = s.candidates.find(
      (x) => isEarlyClose(x.openTs, x.closeTs) && s.now >= x.prevCloseTs && s.now < x.openTs,
    );
    const said = `${c?.dayId}:${utcDay(s.now)}`;
    if (!c || cfg.listEarlyClose || said === earlyCloseSaid) return;
    earlyCloseSaid = said;
    log("info", "the next session is an early close and is not listed (LIST_EARLY_CLOSE)", {
      dayId: c.dayId,
      openTs: c.openTs,
      closeTs: c.closeTs,
    });
  };

  /** Drops what the keeper remembers of days it has finished with. `synced`: every log up to the snapshot is known. */
  const forget = (s: Snapshot, synced: boolean) => {
    const today = utcDay(s.now);
    for (const d of s.days) {
      const finished =
        d.close.final &&
        d.markets.every(
          (m) =>
            m.state !== State.Trading &&
            !m.live &&
            payouts.settled(m) &&
            (m.state === State.Voided || m.feeEscrow === 0n),
        );
      // Without all the logs a market can have traders with a claim that the keeper has not seen.
      if (finished && synced) doneDays.add(dayKey(d.token, d.dayId));
    }
    // Markets go only when no older log can still name them: a deferred claim is found long after its listing.
    if (synced)
      discovery.prune((day, deferred) => {
        const age = today - day.dayId;
        const key = dayKey(day.token, day.dayId);
        if (doneDays.has(key)) return { traders: false, market: false };
        if (age <= LOOKBACK_DAYS || old.found.has(key)) return { traders: true, market: true };
        return { traders: false, market: deferred && age <= cfg.claimMaxAgeDays };
      });
    for (const days of [doneDays, refusals, closeRefusals])
      for (const key of days.keys())
        if (today - Number(key.split(":")[1]) > LOOKBACK_DAYS) days.delete(key);
    old.forget(s);
    const inUse = new Set(s.days.flatMap((d) => d.markets.map((m) => m.address)));
    const needed = (m: Address) => inUse.has(m) || discovery.markets.has(m);
    for (const map of [cache.statics, cache.finals])
      for (const m of map.keys()) if (!needed(m)) map.delete(m);
    payouts.forget(needed);
    // A wait that ended a day ago: nobody tried the action again, so it is not due any more.
    for (const [key, b] of backoff) if (s.now - b.until > DAY) backoff.delete(key);
  };

  const watchdog = () => {
    const since = wall() - lastGood;
    if (since > STALLED_AFTER_MS)
      alerts.raise("keeperStalled", null, "the keeper has done no work for five minutes", {
        seconds: Math.floor(since / 1_000),
      });
  };

  const tick = async (): Promise<TickReport> => {
    const deadline = Date.now() + budgetMs;
    const done: Done = { planned: [], results: [] };
    // Each part runs whatever happened to the ones before it; the earliest failure is the tick's.
    const failures: unknown[] = [];
    // Which RPC knows the present? Everything in this tick goes there.
    const heads = await chooseRpc();
    try {
      landed ??= await executor.resume(deadline);
    } catch (e) {
      log("warn", "the transaction in flight was not checked", { error: safeErrorText(e) });
    }
    const head = await clients.client.getBlock().catch((e) => {
      // Nobody answers who may be asked. How old the newest block is that somebody named is worth a word, but no tick.
      const [newest] = [heads?.primary, heads?.secondary]
        .filter((h) => h !== undefined && h !== null && h !== "otherChain")
        .sort((a, b) => Number(b.timestamp - a.timestamp));
      if (newest) isFresh(newest);
      throw e;
    });
    const fresh = isFresh(head);
    history ??= head.number;
    const synced = await syncLogs(head.number);
    await stocks.learn(discovery.tokens.keys());
    sayMultipliers(history);

    let s: Snapshot | null = null;
    try {
      s = await snapshotAt(head);
      if (landed) {
        record(landed.action, landed, s);
        done.results.push(landed);
        landed = null;
      }
      if (s.tokens.length === 0 && (synced || discovery.failures >= TICK_FAIL_ALERT))
        alerts.raise("noTokens", null, "the keeper knows no token to settle or list", {
          startBlock: cfg.startBlock ?? 0n,
        });
      else if (s.tokens.length > 0) alerts.resolve("noTokens", null);
      noteEarlyClose(s);
      // What has just been settled or swept can make room for the next step, up to the listing. That one goes ahead of the claims, so they
      // wait for a tick with nothing of the kind to send. A step that is refused holds nobody up.
      const wasAble = await act(s, deadline, done);
      const moved = done.results.some((r) => r.status === "sent" && ESSENTIAL.has(r.action.kind));
      if (wasAble && !moved) await pay(s, deadline, done);
    } catch (e) {
      failures.push(e);
    }
    // Without a snapshot there is nothing to judge: the trades wait for the next one.
    if (s) {
      const snap = s;
      const newTrades = discovery.takeTrades();
      sayHeldBack(snap);
      // Only listings actually made at the wait deadline (spec §6.2).
      const forced = done.results
        .filter((r) => r.status === "sent" && r.action.kind === "listDay" && r.action.forced)
        .map((r) => r.action);
      const blockTime = blockTimes();
      const known = [...new Set([...discovery.tokens.keys(), ...(cfg.tokens ?? [])])];
      try {
        await old.search(snap, {
          client: clients.client,
          contracts,
          tokens: known,
          earliest: async () => utcDay(await blockTime(cfg.startBlock ?? 0n)),
          limit: cfg.rpcBatchSize,
        });
      } catch (e) {
        failures.push(e);
      }
      try {
        await runMonitor(
          {
            s: snap,
            history,
            newTrades,
            blockTime,
            forced,
            refusal: (key) => refusals.get(key),
            closeRefusal: (key) => closeRefusals.get(key),
            nameOf: (token) => launch.stockOf(stocks.known.get(token) ?? token)?.ticker ?? token,
            tokenSince: async (token) => {
              const block = discovery.tokens.get(token);
              return block === undefined ? undefined : blockTime(block);
            },
            foundAt: (key) => old.found.get(key)?.foundAt,
            // Only with every log read are all tokens known, and with them all days.
            marketMissing: old.notFound && synced,
            claimsWait,
            gasPrice: head.baseFeePerGas ?? 0n,
            oneTie: (key, fields) => {
              if (oneTies.has(key)) return;
              oneTies.add(key);
              log("info", "a market ended in its tie band and is void", fields);
            },
          },
          rules,
          alerts,
        );
      } catch (e) {
        discovery.trades.unshift(...newTrades);
        failures.push(e);
      }
      forget(snap, synced);
    }
    if (failures.length) throw failures[0];
    if (fresh) {
      lastGood = wall();
      alerts.resolve("keeperStalled", null);
      beat("tick");
    }
    return { now: Number(head.timestamp), block: head.number, ...done };
  };

  return {
    address,
    contracts,
    tick: () => tick().finally(watchdog),
    watch: watchdog,
    async execute(a) {
      const head = await clients.client.getBlock();
      // Every day, finished ones included: the action may target a day tick() no longer reads.
      const s = await snapshotAt(head, new Set());
      const r = await executor.run(a, s);
      record(a, r, s);
      return r;
    },
    gasReport() {
      return Object.fromEntries(
        [...gas].map(([kind, g]) => [
          kind,
          {
            count: g.count,
            max: g.max.toString(),
            mean: (g.total / BigInt(g.count)).toString(),
          },
        ]),
      );
    },
    memory() {
      const inner = (m: ReadonlyMap<unknown, ReadonlySet<unknown>>) =>
        [...m.values()].reduce((n, x) => n + x.size, 0);
      return {
        markets: discovery.markets.size,
        traders: inner(discovery.traders),
        deferredClaims: inner(discovery.deferredClaims),
        deferredReceivers: discovery.deferredReceivers.size,
        trades: discovery.trades.length,
        statics: cache.statics.size,
        finals: cache.finals.size,
        paid: inner(payouts.paid),
        backoff: backoff.size,
        firstSeen: firstSeen.size,
        doneDays: doneDays.size,
        oldDays: old.found.size,
        refusals: refusals.size,
      };
    },
  };
}
