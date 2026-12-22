import { settlement } from "@closari/core";
import {
  type AlertSink,
  type Contracts,
  connect,
  createAlerts,
  discoverContracts,
  jsonLogger,
  type Logger,
} from "@closari/service";
import type { Address } from "viem";
import { type Backoff, claimBackoffs, nextBackoff, pruneQueueBackoff } from "./backoff.ts";
import { assertMockChain, type KeeperConfig } from "./config.ts";
import { Discovery } from "./discovery.ts";
import { type ExecResult, Executor } from "./executor.ts";
import { MockRounds } from "./mock-rounds.ts";
import { runMonitor } from "./monitor.ts";
import {
  type Action,
  actionKey,
  nextFirstSeen,
  type PlannerMemory,
  plan,
  plannableKeys,
} from "./planner.ts";
import { dayKey, newCache, type Snapshot, takeSnapshot } from "./snapshot.ts";
import { StuckActions } from "./stuck.ts";
import { State, utcDay } from "./time.ts";

export type KeeperOptions = { rounds?: MockRounds; log?: Logger; alerts?: AlertSink };
export type TickReport = { now: number; block: bigint; planned: Action[]; results: ExecResult[] };
export type Keeper = {
  address: Address;
  contracts: Contracts;
  tick(): Promise<TickReport>;
  /** Runs one action against a fresh snapshot (tests: duplicate settlements). */
  execute(a: Action): Promise<ExecResult>;
  gasReport(): Record<string, { count: number; max: string; mean: string }>;
};

export async function createKeeper(cfg: KeeperConfig, opts: KeeperOptions = {}): Promise<Keeper> {
  const log = opts.log ?? jsonLogger();
  const alerts = opts.alerts ?? createAlerts({ log, webhookUrl: cfg.alertWebhookUrl });
  const clients = await connect(cfg);
  assertMockChain({ mockRounds: cfg.mockRounds || opts.rounds !== undefined }, clients.chainId);
  const contracts = await discoverContracts(clients.client, cfg.factory);
  const rounds = opts.rounds ?? (cfg.mockRounds ? new MockRounds() : null);
  const executor = new Executor({ clients, contracts, rounds, log, alerts, cfg });
  const discovery = new Discovery(contracts, cfg.startBlock);
  const cache = newCache();
  const backoff = new Map<string, Backoff>();
  const stuck = new StuckActions(alerts);
  const doneDays = new Set<string>();
  const gas = new Map<string, bigint[]>();
  const blockTimes = new Map<bigint, number>();
  const address = clients.account.address;
  let treasuryDay = -1;
  let firstSeen = new Map<string, number>();
  let prevNow: number | null = null;

  const blockTime = async (bn: bigint) => {
    const hit = blockTimes.get(bn);
    if (hit !== undefined) return hit;
    const t = Number((await clients.client.getBlock({ blockNumber: bn })).timestamp);
    blockTimes.set(bn, t);
    return t;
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
    const day =
      a.kind === "settleClose"
        ? s.days.find((d) => d.token === a.token && d.dayId === a.dayId)
        : undefined;
    const settleEnd = day && day.closeTs + settlement.SETTLE_WINDOW;
    setBackoff(key, nextBackoff(a, r, backoff.get(key), now, s.pool, settleEnd));
    // claimMany: a deferral backs off that account (claimKey), a payment clears it (spec §5.7).
    for (const [k, v] of claimBackoffs(a, r, backoff, now)) setBackoff(k, v);
    stuck.record(a, r, s);
    if (r.status === "sent" && r.gasUsed !== undefined)
      gas.set(a.kind, [...(gas.get(a.kind) ?? []), r.gasUsed]);
    if (r.status === "sent" && a.kind === "claimTreasury") treasuryDay = utcDay(now);
    const level =
      r.status === "sent"
        ? "info"
        : r.status === "skipped"
          ? "debug"
          : r.status === "retry"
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

  return {
    address,
    contracts,
    async tick() {
      // Both heads are read together so the head-gap check compares reads from the same moment.
      const [head, head2] = await Promise.all([
        clients.client.getBlock(),
        clients.client2 ? clients.client2.getBlockNumber().catch(() => null) : null,
      ]);
      const newTrades = await discovery.sync(clients.client, head.number, cfg.logChunkBlocks);
      const s = await snapshotAt(head);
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
      const planned = plan(s, cfg, { ...mem, firstSeen });
      const results: ExecResult[] = [];
      for (const a of planned) {
        const r = await executor.run(a, s);
        record(a, r, s);
        results.push(r);
      }
      // Only listings actually made at the wait deadline (spec §6.2).
      const forced = results
        .filter((r) => r.status === "sent" && r.action.kind === "listDay" && r.action.forced)
        .map((r) => r.action);
      await runMonitor({ s, prevNow, newTrades, blockTime, head2, forced }, cfg, alerts);
      prevNow = s.now;
      for (const d of s.days) {
        const done =
          d.close.final &&
          d.markets.every(
            (m) =>
              m.state !== State.Trading &&
              !m.live &&
              m.claims.length === 0 &&
              (m.state === State.Voided || m.feeEscrow === 0n),
          );
        if (done) doneDays.add(dayKey(d.token, d.dayId));
      }
      return { now: s.now, block: s.blockNumber, planned, results };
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
      const out: Record<string, { count: number; max: string; mean: string }> = {};
      for (const [k, v] of gas) {
        // Gas is bigint, so Math.max does not apply.
        let max = 0n;
        for (const x of v) if (x > max) max = x;
        out[k] = {
          count: v.length,
          max: max.toString(),
          mean: (v.reduce((t, x) => t + x, 0n) / BigInt(v.length)).toString(),
        };
      }
      return out;
    },
  };
}
