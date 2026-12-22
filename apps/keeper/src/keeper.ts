import { settlement } from "@closari/core";
import {
  type AlertSink,
  type Contracts,
  connect,
  createAlerts,
  discoverContracts,
  jsonLogger,
  type Logger,
  rawGetLogs,
  safeErrorText,
  TICK_FAIL_ALERT,
} from "@closari/service";
import type { Address } from "viem";
import { type Backoff, claimBackoffs, nextBackoff, pruneQueueBackoff } from "./backoff.ts";
import { assertChain, type KeeperConfig } from "./config.ts";
import { Discovery } from "./discovery.ts";
import { type ExecResult, Executor } from "./executor.ts";
import { MockRounds } from "./mock-rounds.ts";
import { type Heads, RpcWatch, runMonitor } from "./monitor.ts";
import { OldDays } from "./old-days.ts";
import {
  type Action,
  actionKey,
  nextFirstSeen,
  type PlannerMemory,
  plan,
  plannableKeys,
  runOrder,
} from "./planner.ts";
import { dayKey, LOOKBACK_DAYS, newCache, type Snapshot, takeSnapshot } from "./snapshot.ts";
import { StuckActions } from "./stuck.ts";
import { DAY, State, utcDay } from "./time.ts";

/** A tick starts no action, and waits for no receipt, after this long: settleClose is tried again after at most two
 *  minutes, which holds for every token only while no tick is held up by the others. What is left waits for the next
 *  tick, which starts seconds later and plans anew. */
export const TICK_BUDGET_MS = 60_000;
/** A tick waits this long for the event logs. After that it settles with what is known, and the read goes on. */
export const SYNC_WAIT_MS = 10_000;

export type KeeperOptions = {
  rounds?: MockRounds;
  log?: Logger;
  alerts?: AlertSink;
  tickBudgetMs?: number;
  syncWaitMs?: number;
};
export type TickReport = { now: number; block: bigint; planned: Action[]; results: ExecResult[] };
export type Keeper = {
  address: Address;
  contracts: Contracts;
  /** Throws when a part of it failed, after the rest has run. */
  tick(): Promise<TickReport>;
  /** Runs one action against a fresh snapshot (tests: duplicate settlements). */
  execute(a: Action): Promise<ExecResult>;
  gasReport(): Record<string, { count: number; max: string; mean: string }>;
  /** The number of entries in each thing kept between ticks. */
  memory(): Record<string, number>;
};

export async function createKeeper(cfg: KeeperConfig, opts: KeeperOptions = {}): Promise<Keeper> {
  const log = opts.log ?? jsonLogger();
  const alerts = opts.alerts ?? createAlerts({ log, webhooks: cfg.alertWebhooks });
  const budgetMs = opts.tickBudgetMs ?? TICK_BUDGET_MS;
  const syncWaitMs = opts.syncWaitMs ?? SYNC_WAIT_MS;
  const clients = await connect(cfg);
  assertChain({ ...cfg, mockRounds: cfg.mockRounds || opts.rounds !== undefined }, clients.chainId);
  const contracts = await discoverContracts(clients.client, cfg.factory);
  const rounds = opts.rounds ?? (cfg.mockRounds ? new MockRounds() : null);
  const executor = new Executor({ clients, contracts, rounds, log, alerts, cfg });
  const discovery = new Discovery(contracts, cfg.startBlock ?? 0n, {
    getLogs: rawGetLogs(clients.client),
    initialSpan: cfg.logChunkBlocks,
    log,
  });
  const cache = newCache();
  const backoff = new Map<string, Backoff>();
  const stuck = new StuckActions(alerts);
  const watch = new RpcWatch(alerts);
  const old = new OldDays();
  /** By dayKey: why the last listDay was refused. */
  const refusals = new Map<string, string>();
  const doneDays = new Set<string>();
  const gas = new Map<string, { count: number; max: bigint; total: bigint }>();
  const address = clients.account.address;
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
  const readHeads = async (): Promise<Heads> => {
    if (!clients.pair) return undefined;
    const [primary, secondary] = await Promise.all(
      [clients.pair.primary, clients.pair.secondary].map((c) =>
        c.getBlockNumber({ cacheTime: 0 }).catch(() => null),
      ),
    );
    return { primary: primary ?? null, secondary: secondary ?? null };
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
        log,
        cache,
        skipDays,
        oldDays: old.found.values(),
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

  /** Plans on the snapshot and runs the plan while there is time. */
  const act = async (
    s: Snapshot,
    deadline: number,
    done: { planned: Action[]; results: ExecResult[] },
  ) => {
    const run = async (a: Action) => {
      const r = await executor.run(a, s, deadline);
      record(a, r, s);
      done.results.push(r);
      return r;
    };
    // A queue no-op waits only while the pool is unchanged (spec §5.5).
    pruneQueueBackoff(backoff, s.pool);
    const mem: PlannerMemory = {
      backoffUntil: new Map([...backoff].map(([k, v]) => [k, v.until])),
      treasuryDay,
      firstSeen,
    };
    // The hot spare's delay runs from when an action first became plannable (spec §2, hot spare).
    const due = plannableKeys(s, cfg, mem);
    firstSeen = nextFirstSeen(firstSeen, due, s.now);
    stuck.keep(due);
    done.planned = runOrder(
      plan(s, cfg, { ...mem, firstSeen }),
      (key) => backoff.get(key)?.attempts ?? 0,
    );
    for (const [i, a] of done.planned.entries()) {
      // Behind a transaction without a receipt a second one would only queue.
      if (executor.busy || Date.now() >= deadline) {
        log("warn", "the tick ends before its plan does", {
          left: done.planned.length - i,
          why: executor.busy ? "a transaction is in flight" : "out of time",
        });
        return;
      }
      let r = await run(a);
      // A long queue goes on in further batches, as long as each is processed whole.
      if (a.kind !== "processQueue") continue;
      let left = s.pool.queued;
      while (r.status === "sent" && r.processed && r.processed === r.asked) {
        left -= r.processed;
        if (left <= 0 || Date.now() >= deadline) break;
        r = await run({ ...a, maxItems: Math.min(cfg.maxQueueItems, left) });
      }
    }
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
            !m.claimsUnread &&
            m.claims.length === 0 &&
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
    for (const days of [doneDays, refusals])
      for (const key of days.keys())
        if (today - Number(key.split(":")[1]) > LOOKBACK_DAYS) days.delete(key);
    old.forget(s);
    const inUse = new Set(s.days.flatMap((d) => d.markets.map((m) => m.address)));
    for (const map of [cache.statics, cache.finals, cache.zeroClaims])
      for (const m of map.keys()) if (!inUse.has(m) && !discovery.markets.has(m)) map.delete(m);
    // A wait that ended a day ago: nobody tried the action again, so it is not due any more.
    for (const [key, b] of backoff) if (s.now - b.until > DAY) backoff.delete(key);
  };

  return {
    address,
    contracts,
    async tick() {
      const deadline = Date.now() + budgetMs;
      const done: { planned: Action[]; results: ExecResult[] } = { planned: [], results: [] };
      // Each part runs whatever happened to the ones before it; the earliest failure is the tick's.
      const failures: unknown[] = [];
      try {
        landed ??= await executor.resume(deadline);
      } catch (e) {
        log("warn", "the transaction in flight was not checked", { error: safeErrorText(e) });
      }
      // Both heads are read together so the head-gap check compares reads from the same moment.
      const [headRead, heads] = await Promise.allSettled([clients.client.getBlock(), readHeads()]);
      if (heads.status === "fulfilled") watch.check(heads.value);
      if (headRead.status === "rejected") throw headRead.reason;
      const head = headRead.value;
      history ??= head.number;
      const synced = await syncLogs(head.number);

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
        await act(s, deadline, done);
      } catch (e) {
        failures.push(e);
      }
      // Without a snapshot there is nothing to judge: the trades wait for the next one.
      if (s) {
        const newTrades = discovery.takeTrades();
        // Only listings actually made at the wait deadline (spec §6.2).
        const forced = done.results
          .filter((r) => r.status === "sent" && r.action.kind === "listDay" && r.action.forced)
          .map((r) => r.action);
        const blockTime = blockTimes();
        const known = [...new Set([...discovery.tokens.keys(), ...(cfg.tokens ?? [])])];
        try {
          await old.search(s, {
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
              s,
              history,
              newTrades,
              blockTime,
              forced,
              refusal: (key) => refusals.get(key),
              tokenSince: async (token) => {
                const block = discovery.tokens.get(token);
                return block === undefined ? undefined : blockTime(block);
              },
              foundAt: (key) => old.found.get(key)?.foundAt,
              // Only with every log read are all tokens known, and with them all days.
              marketMissing: old.notFound && synced,
            },
            cfg,
            alerts,
          );
        } catch (e) {
          discovery.trades.unshift(...newTrades);
          failures.push(e);
        }
        forget(s, synced);
      }
      if (failures.length) throw failures[0];
      return { now: Number(head.timestamp), block: head.number, ...done };
    },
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
        zeroClaims: inner(cache.zeroClaims),
        backoff: backoff.size,
        firstSeen: firstSeen.size,
        doneDays: doneDays.size,
        oldDays: old.found.size,
        refusals: refusals.size,
      };
    },
  };
}
