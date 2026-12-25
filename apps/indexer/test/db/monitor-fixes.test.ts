import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { alertStore } from "@closari/db";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import { AlertBook, createAlerts } from "@closari/service";
import type { Address } from "viem";
import type { IndexerCtx, Job } from "../../src/context.ts";
import { installDerived } from "../../src/derived/install.ts";
import { ingestPage } from "../../src/ingest.ts";
import { setHalted } from "../../src/meta.ts";
import type { MarketLive, PoolLive } from "../../src/monitor/checks.ts";
import { dayVoidData } from "../../src/monitor/data.ts";
import { MonitorRun, monitorJobs, startMonitor } from "../../src/monitor/monitor.ts";
import { bundleJob } from "../../src/proofs/job.ts";
import { SCENARIO as S, scenarioLogs, scenarioReader, testCtx, waitFor } from "../support/index.ts";

const bytes = (a: Address) => Buffer.from(a.slice(2), "hex");
const pool: PoolLive = {
  usdgBalance: 1_000n,
  freeCash: 600n,
  owedTotal: 400n,
  lpHeld: 5n,
  queuedShares: 5n,
  reserved: 100n,
  navInstant: 1_000n,
};
const healthy = (address: Address): Omit<MarketLive, "returned"> => ({
  address,
  state: 0,
  cash: 100n,
  liability: 100n,
  feeEscrow: 5n,
  paidOut: 0n,
  balance: 105n,
});

describe.skipIf(noPg())("monitor review fixes", () => {
  let t: TestDb;
  let ix: IndexerCtx;
  const blocks: bigint[] = [];
  let poolFails = false;
  let marketAt: (a: Address, block: bigint) => Omit<MarketLive, "returned"> = healthy;
  const chain = {
    pool: async (b: bigint) => {
      blocks.push(b);
      if (poolFails) throw new Error("rpc down");
      return pool;
    },
    markets: async (as: Address[], b: bigint) => {
      blocks.push(b);
      return as.map((a) => marketAt(a, b));
    },
  };
  const [cheap, sweep] = monitorJobs(chain) as [Job, Job];
  const open = async () =>
    (await t.sql`select key, severity from alerts where source = 'monitor' and resolved_at is null`)
      .map((r) => `${r.key}:${r.severity}`)
      .sort();

  beforeAll(async () => {
    t = await freshDatabase();
    const log = () => {};
    ix = await testCtx(t, scenarioReader(), {
      alerts: new AlertBook(createAlerts({ log }), alertStore(t.sql), "indexer", log),
    });
    installDerived(ix);
    await ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs: scenarioLogs() });
    // The scenario's guardian void has a test of its own in monitor.test.ts.
    await t.sql`update config_events set kind = 'held back' where kind = 'GuardianVoided'`;
    await bundleJob.run(ix);
    ix.heads = { primary: BigInt(S.lastBlock), secondary: null };
    ix.recentTrades.clear();
  });
  afterAll(async () => {
    await t?.drop();
  });

  test("a market swept on chain after the cursor is read at the cursor: no I2; the real returned amount counts", async () => {
    marketAt = (a, b) =>
      b >= BigInt(S.lastBlock) + 10n
        ? { ...healthy(a), state: 1, cash: 100n, balance: 0n, paidOut: 0n } // swept later on chain
        : healthy(a);
    await t.sql`update markets set swept = false`;
    blocks.length = 0;
    await sweep.run(ix);
    expect(await open()).toEqual([]);
    expect(blocks.length).toBeGreaterThan(0);
    expect(blocks.every((b) => b === BigInt(S.lastBlock))).toBe(true);
    // Final form with a real sweep ingested: balance 50 + paid 50 + returned 5 covers 105; a hard-coded 0 would not.
    marketAt = (a) => ({ ...healthy(a), state: 1, liability: 999n, balance: 50n, paidOut: 50n });
    await t.sql`update markets set swept_to_pool = 5 where address = ${bytes(S.m0)}`;
    ix.recentTrades.add(S.m0);
    await cheap.run(ix);
    ix.recentTrades.clear();
    expect(await open()).toEqual([]);
    await t.sql`update markets set swept_to_pool = 4 where address = ${bytes(S.m0)}`;
    ix.recentTrades.add(S.m0);
    await cheap.run(ix);
    ix.recentTrades.clear();
    expect(await open()).toEqual([`i2:${S.m0}:critical`]);
    await t.sql`update markets set swept_to_pool = null where address = ${bytes(S.m0)}`;
    marketAt = healthy;
    await sweep.run(ix);
    expect(await open()).toEqual([]);
  });

  test("market checks are skipped while a backfill is far behind or ingestion is halted; the pool stays watched at the head", async () => {
    Object.assign(pool, { usdgBalance: 1n });
    ix.heads = { primary: BigInt(S.lastBlock) + 10_000n, secondary: null };
    marketAt = (a) => ({ ...healthy(a), liability: 999n });
    await t.sql`update markets set swept = false`;
    blocks.length = 0;
    await sweep.run(ix);
    ix.recentTrades.add(S.m0);
    await cheap.run(ix);
    // No market read at all; the pool was read at the head and is critical.
    expect(blocks).toEqual([BigInt(S.lastBlock) + 10_000n]);
    expect(await open()).toEqual(["poolSolvency:usdg:critical"]);
    expect(ix.recentTrades.has(S.m0)).toBe(true); // kept for the next in-sync run
    Object.assign(pool, { usdgBalance: 1_000n });
    ix.heads = { primary: BigInt(S.lastBlock), secondary: null };
    await setHalted(ix.sql, { block: 1, reason: "test" });
    blocks.length = 0;
    await sweep.run(ix);
    await cheap.run(ix);
    expect(blocks).toEqual([BigInt(S.lastBlock)]); // the pool read only
    expect(await open()).toEqual([]);
    await setHalted(ix.sql, null);
    ix.recentTrades.clear();
    marketAt = healthy;
    // The gate is at most 100 blocks, whatever LAG_ALERT_BLOCKS says.
    ix.heads = { primary: BigInt(S.lastBlock) + 101n, secondary: null };
    ix.recentTrades.add(S.m0);
    await cheap.run(ix);
    expect(ix.recentTrades.has(S.m0)).toBe(true);
    ix.heads = { primary: BigInt(S.lastBlock) + 100n, secondary: null };
    await cheap.run(ix);
    expect(ix.recentTrades.size).toBe(0); // drained by the run that checked it
    ix.heads = { primary: BigInt(S.lastBlock), secondary: null };
    await cheap.run(ix);
    expect(await open()).toEqual([]);
  });

  test("one failing check does not skip the rest; trade invariants run before the pool read; a lasting failure alerts", async () => {
    poolFails = true;
    marketAt = (a) => ({ ...healthy(a), liability: 999n });
    ix.recentTrades.add(S.m0);
    await t.sql`update proof_bundles set recompute_ok = false`;
    for (let i = 0; i < 3; i++) await cheap.run(ix);
    ix.recentTrades.clear();
    expect(await open()).toEqual([
      `i1:${S.m0}:critical`,
      "monitorCheckFailed:pool:warn",
      `recompute:${S.token}:${S.day}:critical`,
    ]);
    poolFails = false;
    marketAt = healthy;
    await t.sql`update proof_bundles set recompute_ok = true`;
    await sweep.run(ix);
    await cheap.run(ix);
    expect(await open()).toEqual([]);
  });

  test("a secondary RPC that does not answer keeps its own warn open instead of resolving the gap", async () => {
    ix.heads = {
      primary: BigInt(S.lastBlock) + 30n,
      secondary: BigInt(S.lastBlock),
      secondaryDown: false,
      apart: 16,
    };
    await cheap.run(ix);
    expect(await open()).toEqual(["headGap:warn"]);
    ix.heads = { primary: BigInt(S.lastBlock) + 30n, secondary: null, secondaryDown: true };
    await cheap.run(ix);
    expect(await open()).toEqual(["secondaryRpcDown:warn"]);
    ix.heads = { primary: BigInt(S.lastBlock), secondary: null };
    await cheap.run(ix);
    expect(await open()).toEqual([]);
  });

  test("1,000 open alerts cost one load and no writes; a changed severity or an old row is written", async () => {
    const rows = Array.from({ length: 1_000 }, (_, i) => ({ key: `proofUnverifiable:${i}` }));
    await t.sql`insert into alerts (key, code, severity, source, msg, detail, first_seen, last_seen, count)
      select 'proofUnverifiable:' || i, 'proofUnverifiable', 'warn', 'monitor', 'm', '{}'::jsonb, now(), now(), 1
      from generate_series(0, 999) i`;
    const writes: string[] = [];
    const base = alertStore(t.sql);
    const store = {
      ...base,
      upsert: async (a: Parameters<typeof base.upsert>[0]) => {
        writes.push(a.key);
        await base.upsert(a);
      },
    };
    const run = new MonitorRun(ix, store);
    await run.load();
    const f = (key: string) => ({ code: "proofUnverifiable" as const, key, msg: "m" });
    await run.raiseAndSettle(
      "proofUnverifiable:",
      rows.map((r) => f(r.key)),
    );
    expect([run.loads, writes.length]).toEqual([1, 0]);
    // Opened by an earlier build whose table called it critical: written again with this table's severity.
    await t.sql`update alerts set severity = 'critical' where key = 'proofUnverifiable:5'`;
    await run.load();
    await run.raise(f("proofUnverifiable:5"));
    expect(writes).toEqual(["proofUnverifiable:5"]);
    expect(
      Array.from(await t.sql`select severity from alerts where key = 'proofUnverifiable:5'`),
    ).toEqual([{ severity: "warn" }]);
    await t.sql`update alerts set last_seen = now() - interval '10 minutes' where key = 'proofUnverifiable:6'`;
    const run2 = new MonitorRun(ix, store);
    await run2.load();
    await run2.raise(f("proofUnverifiable:6"));
    expect(writes).toEqual(["proofUnverifiable:5", "proofUnverifiable:6"]);
    await run2.raiseAndSettle("proofUnverifiable:", [f("proofUnverifiable:6")]);
    expect((await open()).length).toBe(1);
    await t.sql`delete from alerts where source = 'monitor'`;
  });

  test("the monitor timer keeps running while ingestion is halted and survives a failing job", async () => {
    await setHalted(ix.sql, { block: 1, reason: "test" });
    let ran = 0;
    const jobs: Job[] = [
      {
        name: "bad",
        everyMs: 0,
        run: async () => {
          throw new Error("x");
        },
      },
      {
        name: "ok",
        everyMs: 0,
        run: async () => {
          ran += 1;
        },
      },
    ];
    const stop = startMonitor(ix, jobs);
    await waitFor(() => ran >= 2, "two monitor runs", 5_000);
    await stop();
    await setHalted(ix.sql, null);
  });

  test("a day counts in the void rates only when every listing is final or the bell is 30 minutes past", async () => {
    const [r0] =
      await t.sql`select extract(epoch from close_ts)::bigint::text as close from listings limit 1`;
    const closeTs = Number(r0?.close);
    await t.sql.begin(async (s) => {
      await s`create temp table x on commit drop as select * from listings`;
      await s`update x set day_id = day_id + 50, log_index = log_index + 5000`;
      await s`insert into listings select * from x`;
    });
    // A second listing of the same new day under another token, with no settlement.
    await t.sql.begin(async (s) => {
      await s`create temp table y on commit drop as select * from listings where day_id = ${S.day + 50}`;
      await s`update y set token = ${bytes(S.token2)}, log_index = log_index + 1`;
      await s`insert into listings select * from y`;
    });
    await t.sql`insert into settlements (token, day_id, kind, day_void, final) values (${bytes(S.token)}, ${S.day + 50}, 0, 6, true)`;
    const days = async (now: number) => (await dayVoidData(ix, now)).map((d) => d.dayId);
    expect(await days(closeTs + 100)).not.toContain(S.day + 50);
    expect(await days(closeTs + 1_801)).toContain(S.day + 50);
    await t.sql`insert into settlements (token, day_id, kind, day_void, final) values (${bytes(S.token2)}, ${S.day + 50}, 0, 0, true)`;
    expect(await days(closeTs + 100)).toContain(S.day + 50);
    await t.sql`delete from settlements where day_id = ${S.day + 50}`;
    await t.sql`delete from listings where day_id = ${S.day + 50}`;
  });
});
