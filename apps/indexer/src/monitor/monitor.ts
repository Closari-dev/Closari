import { alertStore, getState, setState } from "@closari/db";
import {
  ALERT_CODES,
  type AlertStore,
  alertRow,
  reserveAlertBps,
  safeErrorText,
} from "@closari/service";
import type { Address } from "viem";
import type { Finding, IndexerCtx, Job } from "../context.ts";
import { getCursor, isHalted } from "../meta.ts";
import {
  bundleFindings,
  dayVoidRolling,
  dayVoidStop,
  depositCapChanges,
  FEED_ALERTS,
  type FeedRow,
  type FeedState,
  feedFindings,
  feedUnmeasured,
  guardianVoids,
  headGap,
  inTradingWindow,
  LagTracker,
  lateSettlement,
  marketInvariants,
  medianStepBps,
  poolReserve,
  poolSolvency,
  poolUnbooked,
  secondaryDown,
  settledPhaseChangeAt,
  stepFinding,
  stepWindowStart,
  voidLossStop,
} from "./checks.ts";
import {
  bundleData,
  dayVoidData,
  depositCapData,
  feedRows,
  guardianVoidData,
  lateSettlementData,
  type MonitorChain,
  settledRounds,
  sweptReturns,
  unsweptMarkets,
  voidLossData,
} from "./data.ts";
import { timelockJob } from "./timelock.ts";

/** An open alert is refreshed in the store at most this often (so `count` counts refreshes, not ticks). */
export const REFRESH_S = 300;
/** A check that keeps failing raises one warn alert after this many consecutive failures. */
export const CHECK_FAIL_ALERT = 3;
const SOURCE = "monitor";

/** One monitor run's view of its alerts: the open ones are loaded once, an unchanged open alert costs no write, and
 *  settling resolves from the loaded set. The webhook sink still sees every raise (it limits per key per hour). */
export class MonitorRun {
  private open = new Map<string, { severity: string; seen: number }>();
  loads = 0;
  constructor(
    private readonly ix: IndexerCtx,
    private readonly store: AlertStore = alertStore(ix.sql),
    private readonly nowMs: () => number = Date.now,
  ) {}

  async load(): Promise<void> {
    this.loads += 1;
    const rows = await this.ix.sql<{ key: string; severity: string; seen: string }[]>`
      select key, severity, extract(epoch from last_seen)::text as seen from alerts
      where source = ${SOURCE} and resolved_at is null`;
    this.open = new Map(rows.map((r) => [r.key, { severity: r.severity, seen: Number(r.seen) }]));
  }

  async raise(f: Finding): Promise<void> {
    const now = this.nowMs() / 1_000;
    const cur = this.open.get(f.key);
    const { severity } = ALERT_CODES[f.code];
    // The severity differs when an earlier build, with another table, raised the open alert.
    if (!cur || cur.severity !== severity || now - cur.seen >= REFRESH_S) {
      try {
        await this.store.upsert(alertRow(SOURCE, f));
        this.open.set(f.key, { severity, seen: now });
      } catch (e) {
        this.ix.log("warn", "alert store failed", {
          alert: f.key,
          error: e instanceof Error ? e.name : "unknown",
        });
      }
    }
    this.ix.alerts.sink.raiseKey(f.code, f.key, f.msg, f.detail, { once: f.once });
  }

  /** Raises every finding, then resolves this prefix's open alerts that were not raised now (spec D27), except those in
   *  `unmeasured`: this run cannot tell whether they are over. */
  async raiseAndSettle(
    prefix: string,
    findings: (Finding | null)[],
    unmeasured: Iterable<string> = [],
  ): Promise<void> {
    const active = new Set(unmeasured);
    for (const f of findings) {
      if (!f) continue;
      active.add(f.key);
      await this.raise(f);
    }
    await this.settle(prefix, active);
  }

  async settle(prefix: string, active: ReadonlySet<string>): Promise<void> {
    for (const key of [...this.open.keys()])
      if (key.startsWith(prefix) && !active.has(key)) {
        await this.store.resolve(key);
        this.open.delete(key);
      }
  }

  async resolve(key: string): Promise<void> {
    if (this.open.delete(key)) await this.store.resolve(key);
  }
}

async function invariants(
  ix: IndexerCtx,
  chain: MonitorChain,
  markets: Address[],
  block: bigint,
): Promise<Finding[]> {
  const out: Finding[] = [];
  const returned = await sweptReturns(ix, markets);
  for (let i = 0; i < markets.length; i += 50) {
    for (const m of await chain.markets(markets.slice(i, i + 50), block))
      out.push(...marketInvariants({ ...m, returned: returned.get(m.address) ?? 0n }));
  }
  return out;
}

/** The cursor-pinned checks (market invariants) need a database that matches the chain at the cursor, and a cursor
 *  on the live branch: not before the initial catch-up, not while a backfill is far behind (the gate is at most 100
 *  blocks, so a node keeping about 128 blocks of state can always serve the reads), and not while ingestion is halted
 *  (the cursor may sit on a dead branch). Pool solvency needs no database state and is read at the head instead. */
export const SYNC_GATE_MAX = 100;
export async function inSync(ix: IndexerCtx, cursor: bigint, head: bigint): Promise<boolean> {
  const target = head - BigInt(ix.cfg.confirmations);
  const gate = BigInt(Math.min(ix.cfg.lagAlertBlocks, SYNC_GATE_MAX));
  return head > 0n && target - cursor <= gate && !(await isHalted(ix.sql));
}

const phaseKey = (feed: Address) => `indexer.feedPhase:${feed.toLowerCase()}`;
/** The proxy's phase as last stored; a change is stamped with `now` (changedAt 0: the value of the earliest read). */
async function trackPhase(
  ix: IndexerCtx,
  feed: Address,
  phase: number,
  now: number,
): Promise<{ phase: number; changedAt: number }> {
  const prev = await getState<{ phase: number; changedAt: number }>(ix.sql, phaseKey(feed));
  const next = !prev
    ? { phase, changedAt: 0 }
    : prev.phase === phase
      ? prev
      : { phase, changedAt: now };
  if (next !== prev) await setState(ix.sql, phaseKey(feed), next);
  return next;
}
/** A feed's median step is measured at most hourly: walking 5 trading days of rounds costs up to 2,000 reads. */
const STEP_EVERY_S = 3_600;
const STEP_MAX_READS = 2_000;

export function monitorJobs(chain: MonitorChain, cheapEveryMs = 15_000): Job[] {
  const lag = new LagTracker();
  const fails = new Map<string, number>();
  const cheap: Job = {
    name: "monitor.cheap",
    everyMs: cheapEveryMs,
    async run(ix) {
      const run = new MonitorRun(ix);
      await run.load();
      const check = async (name: string, fn: () => Promise<void>) => {
        try {
          await fn();
          fails.set(name, 0);
          await run.resolve(`monitorCheckFailed:${name}`);
        } catch (e) {
          const n = (fails.get(name) ?? 0) + 1;
          fails.set(name, n);
          ix.log("error", "monitor check failed", {
            check: name,
            error: safeErrorText(e),
            failures: n,
          });
          if (n >= CHECK_FAIL_ALERT)
            await run.raise({
              code: "monitorCheckFailed",
              key: `monitorCheckFailed:${name}`,
              msg: "a monitor check keeps failing",
              detail: { check: name, error: safeErrorText(e) },
            });
        }
      };
      const cur = await getCursor(ix.db);
      if (!cur) return;
      let heads = ix.heads;
      await check("heads", async () => {
        if (chain.heads) heads = { ...(await chain.heads()) };
      });
      const target = heads.primary - BigInt(ix.cfg.confirmations);
      const now = (await ix.reader.block(cur.block)).timestamp;
      await check("headGap", async () => {
        await run.raiseAndSettle("headGap", [headGap({ ...heads, secondaryDown: false })]);
        await run.raiseAndSettle("secondaryRpcDown", [secondaryDown(heads.secondaryDown === true)]);
      });
      await check("indexerLag", () =>
        run.raiseAndSettle("indexerLag", [
          lag.check(cur.block, target, Date.now(), ix.cfg.lagAlertBlocks),
        ]),
      );
      await check("dayVoids", async () => {
        const dv = await dayVoidData(ix, now);
        await run.raiseAndSettle("dayVoids7d", [dayVoidRolling(dv)]);
        await run.raiseAndSettle("dayVoidStop", [dayVoidStop(dv)]);
      });
      await check("voidLossStop", async () =>
        run.raiseAndSettle("voidLossStop", [voidLossStop(await voidLossData(ix))]),
      );
      await check("lateSettlement", async () =>
        run.raiseAndSettle("lateSettlement:", lateSettlement(await lateSettlementData(ix), now)),
      );
      await check("depositCap", async () => {
        const fs = depositCapChanges(await depositCapData(ix), now);
        for (const code of ["depositsClosed", "depositCapSet"] as const)
          await run.raiseAndSettle(
            `${code}:`,
            fs.filter((f) => f.code === code),
          );
      });
      await check("guardianVoid", async () =>
        run.raiseAndSettle("guardianVoid:", guardianVoids(await guardianVoidData(ix), now)),
      );
      await check("bundles", async () => {
        const bf = bundleFindings(await bundleData(ix), ix.archive ? 3 : 2);
        await run.raiseAndSettle(
          "recompute:",
          bf.filter((f) => f.code === "recomputeMismatch"),
        );
        await run.raiseAndSettle(
          "proofUnverifiable:",
          bf.filter((f) => f.code === "proofUnverifiable"),
        );
        await run.raiseAndSettle(
          "proofLevel:",
          bf.filter((f) => f.code === "proofLevelShortfall"),
        );
        await run.raiseAndSettle(
          "proofLevelSameBlock:",
          bf.filter((f) => f.code === "proofLevelSameBlock"),
        );
        await run.raiseAndSettle(
          "proofLevelSameBlockToken:",
          bf.filter((f) => f.code === "proofLevelSameBlockToken"),
        );
      });
      const synced = await inSync(ix, cur.block, heads.primary);
      if (synced) {
        // Markets traded since the last run are checked at once (only raised here; the full sweep resolves).
        await check("recentTrades", async () => {
          const markets = [...ix.recentTrades];
          for (const f of await invariants(ix, chain, markets, cur.block)) await run.raise(f);
          for (const m of markets) ix.recentTrades.delete(m);
        });
      }
      // Solvency needs no database state: read at the head (less confirmations), so it stays watched while ingestion
      // lags or is halted.
      if (heads.primary > 0n)
        await check("pool", async () => {
          const pool = await chain.pool(target);
          await run.raiseAndSettle("poolSolvency:", poolSolvency(pool));
          await run.raiseAndSettle("poolUnbooked", [poolUnbooked(pool)]);
          await run.raiseAndSettle("poolReserve", [
            poolReserve(pool, reserveAlertBps(ix.cfg.reservedAlertBps, pool.maxReservedBps)),
          ]);
        });
      await setState(ix.sql, "indexer.lastMonitor", Math.floor(Date.now() / 1_000));
      ix.beat?.("checks");
    },
  };
  const sweep: Job = {
    name: "monitor.sweep",
    everyMs: 60_000,
    async run(ix) {
      const cur = await getCursor(ix.db);
      if (
        !cur ||
        !(await inSync(ix, cur.block, (await chain.heads?.())?.primary ?? ix.heads.primary))
      )
        return;
      const run = new MonitorRun(ix);
      await run.load();
      const fs = await invariants(ix, chain, await unsweptMarkets(ix), cur.block);
      await run.raiseAndSettle(
        "i1:",
        fs.filter((f) => f.code === "i1"),
      );
      await run.raiseAndSettle(
        "i2:",
        fs.filter((f) => f.code === "i2"),
      );
    },
  };
  /** Each feed's last measured step and the head's time then. In memory only: after a restart no step is known until the
   *  next walk, and an open step alert waits for it. */
  const steps = new Map<Address, { at: number; bps: number }>();
  /** Spec §11.6. Runs every 5 minutes at any hour (only the feed-age alert is limited to the trading window), so an
   *  aggregator switch between the bell and the end of a day's settle window, (C, C + 2 h], is seen within minutes and
   *  stays raised for a day; the settlement records catch a switch the poll missed (spec §16). A feed that cannot be
   *  read holds back no other feed and keeps its own open alerts as they are; the run still fails at its end, so a read
   *  that keeps failing raises `jobFailed:monitor.feeds`. */
  const feeds: Job = {
    name: "monitor.feeds",
    everyMs: 300_000,
    // Up to 2,000 reads per feed when steps are measured: on its own loop, so monitor.cheap (recompute mismatch,
    // solvency, the void stops) never waits behind it.
    ownLoop: true,
    async run(ix) {
      const fc = chain.feeds;
      if (!fc) return;
      const cur = await getCursor(ix.db);
      if (!cur) return;
      // The head's time, not the cursor's: the feeds are read at the head, and during a resync the cursor's time is
      // days behind (every run would otherwise see a stale feed and walk a whole step window).
      const heads = chain.heads ? await chain.heads() : ix.heads;
      const now = (await ix.reader.block(heads.primary > 0n ? heads.primary : cur.block)).timestamp;
      const run = new MonitorRun(ix);
      await run.load();
      let failure: unknown;
      const failed = (r: FeedRow, read: string, e: unknown) => {
        ix.log("error", "feed read failed", {
          ticker: r.ticker,
          feed: r.feed,
          read,
          error: safeErrorText(e),
        });
        failure ??= e;
      };
      const rows = await feedRows(ix);
      const inSession = inTradingWindow(now);
      const states: FeedState[] = [];
      const unmeasured = new Set<string>();
      for (const r of rows) {
        try {
          const latest = await fc.latest(r.feed);
          const phase = latest ? Number(latest.roundId >> 64n) : null;
          states.push({
            ...r,
            unreadable: latest === null,
            updatedAt: latest?.updatedAt ?? null,
            phase,
            accessController: await fc.accessController(r.feed),
            medianStepBps: steps.get(r.feed)?.bps ?? null,
            lastPhase: phase === null ? null : await trackPhase(ix, r.feed, phase, now),
            settledPhaseChangeAt: settledPhaseChangeAt(await settledRounds(ix, r.token, r.feed)),
          });
        } catch (e) {
          failed(r, "state", e);
          for (const code of FEED_ALERTS) unmeasured.add(`${code}:${r.feed}`);
        }
      }
      for (const key of feedUnmeasured(states, inSession)) unmeasured.add(key);
      const fs = feedFindings(states, now, inSession);
      for (const code of FEED_ALERTS)
        await run.raiseAndSettle(
          `${code}:`,
          fs.filter((f) => f.code === code),
          unmeasured,
        );
      // The steps come last, so a slow or failing walk holds back no alert above. Only once the database has caught up
      // with the chain, and at most hourly per feed; a walk that failed, or found no step, is tried again next run.
      if (await inSync(ix, cur.block, heads.primary)) {
        const since = stepWindowStart(now);
        for (const r of rows) {
          if (now - (steps.get(r.feed)?.at ?? 0) < STEP_EVERY_S) continue;
          try {
            const bps = medianStepBps(await fc.answersSince(r.feed, since, STEP_MAX_READS));
            if (bps === null) continue;
            steps.set(r.feed, { at: now, bps });
            const f = stepFinding(r, bps);
            if (f) await run.raise(f);
            else await run.resolve(`feedStepAboveBand:${r.feed}`);
          } catch (e) {
            failed(r, "steps", e);
          }
        }
      }
      if (failure !== undefined) throw failure;
    },
  };
  return [cheap, sweep, feeds, timelockJob(chain)];
}

/** Spec §7: the monitor runs on its own timer, apart from the ingest loop, so it keeps watching while ingestion is
 *  halted or failing. A failing job is logged (an alert if it keeps failing) and tried again at its next time. */
export function startMonitor(ix: IndexerCtx, jobs: Job[]): () => Promise<void> {
  let stopped = false;
  const failures = new Map<string, number>();
  const runOne = async (j: Job) => {
    try {
      await j.run(ix);
      failures.set(j.name, 0);
      await ix.alerts.clear(`jobFailed:${j.name}`);
    } catch (e) {
      const n = (failures.get(j.name) ?? 0) + 1;
      failures.set(j.name, n);
      ix.log("error", "job failed", { job: j.name, error: safeErrorText(e), failures: n });
      if (n >= 3)
        await ix.alerts
          .raise("jobFailed", `jobFailed:${j.name}`, "a periodic indexer job keeps failing", {
            job: j.name,
            error: safeErrorText(e),
          })
          .catch(() => {});
    }
  };
  const loopOf = async (group: Job[]) => {
    const last = new Map<string, number>();
    while (!stopped) {
      for (const j of group) {
        if (stopped) break;
        if (Date.now() - (last.get(j.name) ?? 0) < j.everyMs) continue;
        last.set(j.name, Date.now());
        await runOne(j);
      }
      await Bun.sleep(250);
    }
  };
  const shared = jobs.filter((j) => !j.ownLoop);
  const loops = [loopOf(shared), ...jobs.filter((j) => j.ownLoop).map((j) => loopOf([j]))];
  return async () => {
    stopped = true;
    await Promise.all(loops);
  };
}
