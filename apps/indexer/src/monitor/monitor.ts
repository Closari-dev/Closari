import { alertStore, setState } from "@closari/db";
import { AlertBook } from "@closari/service";
import type { Address } from "viem";
import type { Finding, IndexerCtx, Job } from "../context.ts";
import { getCursor } from "../meta.ts";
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
  voidLossStop,
} from "./checks.ts";
import {
  bundleData,
  dayVoidData,
  lateSettlementData,
  type MonitorChain,
  unsweptMarkets,
  voidLossData,
} from "./data.ts";

const books = new WeakMap<IndexerCtx, AlertBook>();
/** The monitor's alerts share the indexer's sink (same hourly webhook limit) and are stored with source "monitor". */
export function monitorBook(ix: IndexerCtx): AlertBook {
  let b = books.get(ix);
  if (!b) {
    b = new AlertBook(ix.alerts.sink, alertStore(ix.sql), "monitor", ix.log);
    books.set(ix, b);
  }
  return b;
}

/** Raises every finding, then resolves this prefix's open alerts that were not raised now (spec D27). */
export async function raiseAndSettle(
  book: AlertBook,
  prefix: string,
  findings: (Finding | null)[],
): Promise<void> {
  const active = new Set<string>();
  for (const f of findings) {
    if (!f) continue;
    active.add(f.key);
    await book.raise(f.code, f.key, f.severity, f.msg, f.detail);
  }
  await book.settle(prefix, active);
}

async function invariants(chain: MonitorChain, markets: Address[]): Promise<Finding[]> {
  const out: Finding[] = [];
  for (let i = 0; i < markets.length; i += 50) {
    for (const m of await chain.markets(markets.slice(i, i + 50)))
      out.push(...marketInvariants({ ...m, returned: 0n }));
  }
  return out;
}

export function monitorJobs(chain: MonitorChain): Job[] {
  const lag = new LagTracker();
  const cheap: Job = {
    name: "monitor.cheap",
    everyMs: 0,
    async run(ix) {
      const book = monitorBook(ix);
      const cur = await getCursor(ix.db);
      if (!cur) return;
      const now = (await ix.reader.block(cur.block)).timestamp;
      await raiseAndSettle(book, "headGap", [headGap(ix.heads.primary, ix.heads.secondary)]);
      await raiseAndSettle(book, "indexerLag", [
        lag.check(cur.block, ix.heads.primary, Date.now(), ix.cfg.lagAlertBlocks),
      ]);
      const dv = await dayVoidData(ix);
      await raiseAndSettle(book, "dayVoids7d", [dayVoidRolling(dv)]);
      await raiseAndSettle(book, "dayVoidStop", [dayVoidStop(dv)]);
      await raiseAndSettle(book, "voidLossStop", [voidLossStop(await voidLossData(ix))]);
      await raiseAndSettle(
        book,
        "lateSettlement:",
        lateSettlement(await lateSettlementData(ix), now),
      );
      const bf = bundleFindings(await bundleData(ix));
      await raiseAndSettle(
        book,
        "recompute:",
        bf.filter((f) => f.code === "recomputeMismatch"),
      );
      await raiseAndSettle(
        book,
        "proofUnverifiable:",
        bf.filter((f) => f.code === "proofUnverifiable"),
      );
      const pool = await chain.pool();
      await raiseAndSettle(book, "poolSolvency:", poolSolvency(pool));
      await raiseAndSettle(book, "poolReserve", [poolReserve(pool, ix.cfg.reservedAlertBps)]);
      // Markets traded in this tick are checked at once; only raised here, resolved by the full sweep.
      for (const f of await invariants(chain, [...ix.recentTrades]))
        await book.raise(f.code, f.key, f.severity, f.msg, f.detail);
      await setState(ix.sql, "indexer.lastMonitor", Math.floor(Date.now() / 1_000));
    },
  };
  const sweep: Job = {
    name: "monitor.sweep",
    everyMs: 60_000,
    async run(ix) {
      const book = monitorBook(ix);
      const fs = await invariants(chain, await unsweptMarkets(ix));
      await raiseAndSettle(
        book,
        "i1:",
        fs.filter((f) => f.code === "i1"),
      );
      await raiseAndSettle(
        book,
        "i2:",
        fs.filter((f) => f.code === "i2"),
      );
    },
  };
  return [cheap, sweep];
}
