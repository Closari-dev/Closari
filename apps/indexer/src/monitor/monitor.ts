import { alertStore, setState } from "@closari/db";
import { type AlertStore, safeErrorText } from "@closari/service";
import type { Address } from "viem";
import type { Finding, IndexerCtx, Job } from "../context.ts";
import { getCursor, isHalted } from "../meta.ts";
import {
  bundleFindings,
  dayVoidRolling,
  dayVoidStop,
  headGap,
  LagTracker,
  lateSettlement,
  marketInvariants,
  poolReserve,
  poolSolvency,
  secondaryDown,
  voidLossStop,
} from "./checks.ts";
import {
  bundleData,
  dayVoidData,
  lateSettlementData,
  type MonitorChain,
  sweptReturns,
  unsweptMarkets,
  voidLossData,
} from "./data.ts";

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
    if (!cur || cur.severity !== f.severity || now - cur.seen >= REFRESH_S) {
      try {
        await this.store.upsert({
          key: f.key,
          code: f.code,
          severity: f.severity,
          source: SOURCE,
          msg: f.msg,
          detail: f.detail ?? {},
        });
        this.open.set(f.key, { severity: f.severity, seen: now });
      } catch (e) {
        this.ix.log("warn", "alert store failed", {
          alert: f.key,
          error: e instanceof Error ? e.name : "unknown",
        });
      }
    }
    this.ix.alerts.sink.raise(f.key, f.msg, { code: f.code, severity: f.severity, ...f.detail });
  }

  /** Raises every finding, then resolves this prefix's open alerts that were not raised now (spec D27). */
  async raiseAndSettle(prefix: string, findings: (Finding | null)[]): Promise<void> {
    const active = new Set<string>();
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
 *  on the live branch: not before the first catch-up, not while a backfill is far behind (the gate is at most 100
 *  blocks, so a node keeping about 128 blocks of state can always serve the reads), and not while ingestion is halted
 *  (the cursor may sit on a dead branch). Pool solvency needs no database state and is read at the head instead. */
export const SYNC_GATE_MAX = 100;
export async function inSync(ix: IndexerCtx, cursor: bigint, head: bigint): Promise<boolean> {
  const target = head - BigInt(ix.cfg.confirmations);
  const gate = BigInt(Math.min(ix.cfg.lagAlertBlocks, SYNC_GATE_MAX));
  return head > 0n && target - cursor <= gate && !(await isHalted(ix.sql));
}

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
              severity: "warn",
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
        await run.raiseAndSettle("headGap", [headGap(heads.primary, heads.secondary)]);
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
      await check("bundles", async () => {
        const bf = bundleFindings(await bundleData(ix));
        await run.raiseAndSettle(
          "recompute:",
          bf.filter((f) => f.code === "recomputeMismatch"),
        );
        await run.raiseAndSettle(
          "proofUnverifiable:",
          bf.filter((f) => f.code === "proofUnverifiable"),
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
          await run.raiseAndSettle("poolReserve", [poolReserve(pool, ix.cfg.reservedAlertBps)]);
        });
      await setState(ix.sql, "indexer.lastMonitor", Math.floor(Date.now() / 1_000));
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
  return [cheap, sweep];
}

/** Spec §7: the monitor runs on its own timer, apart from the ingest loop, so it keeps watching while ingestion is
 *  halted or failing. A failing job is logged (an alert if it keeps failing) and tried again at its next time. */
export function startMonitor(ix: IndexerCtx, jobs: Job[]): () => Promise<void> {
  let stopped = false;
  const last = new Map<string, number>();
  const failures = new Map<string, number>();
  const loop = (async () => {
    while (!stopped) {
      for (const j of jobs) {
        if (stopped) break;
        if (Date.now() - (last.get(j.name) ?? 0) < j.everyMs) continue;
        last.set(j.name, Date.now());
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
              .raise(
                "jobFailed",
                `jobFailed:${j.name}`,
                "warn",
                "a periodic indexer job keeps failing",
                {
                  job: j.name,
                  error: safeErrorText(e),
                },
              )
              .catch(() => {});
        }
      }
      await Bun.sleep(250);
    }
  })();
  return async () => {
    stopped = true;
    await loop;
  };
}
