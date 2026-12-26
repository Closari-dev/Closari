import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { iLMSRMarketAbi, marketFactoryAbi } from "@closari/core";
import { alertStore } from "@closari/db";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import { AlertBook, createAlerts } from "@closari/service";
import type { Address } from "viem";
import type { IndexerCtx } from "../../src/context.ts";
import { installDerived } from "../../src/derived/install.ts";
import { ingestPage } from "../../src/ingest.ts";
import type { MarketLive, PoolLive } from "../../src/monitor/checks.ts";
import { monitorJobs } from "../../src/monitor/monitor.ts";
import { bundleJob } from "../../src/proofs/job.ts";
import {
  A,
  fakeLog,
  SCENARIO as S,
  scenarioLogs,
  scenarioReader,
  testCtx,
} from "../support/index.ts";

const pool: PoolLive = {
  usdgBalance: 1_000n,
  freeCash: 600n,
  owedTotal: 400n,
  lpHeld: 5n,
  queuedShares: 5n,
  reserved: 100n,
  navInstant: 1_000n,
};
let markets: Omit<MarketLive, "returned">[] = [];
const chain = {
  pool: async () => pool,
  markets: async (as: Address[]) => markets.filter((m) => as.includes(m.address)),
};
const bytes = (a: Address) => Buffer.from(a.slice(2), "hex");

describe.skipIf(noPg())("monitor (spec §7)", () => {
  let t: TestDb;
  let ix: IndexerCtx;
  let now = 1_000;
  const posts: { alert: string }[] = [];
  const [cheap, sweep] = monitorJobs(chain) as [
    ReturnType<typeof monitorJobs>[0],
    ReturnType<typeof monitorJobs>[0],
  ];
  // Sorted in JS: the database collation may order mixed case differently.
  const open = async () =>
    (await t.sql`select key, severity from alerts where source = 'monitor' and resolved_at is null`)
      .map((r) => `${r.key}:${r.severity}`)
      .sort();

  beforeAll(async () => {
    t = await freshDatabase();
    const log = () => {};
    const sink = createAlerts({
      log,
      webhooks: { critical: "https://hook.example", warn: "https://hook.example" },
      fetch: (async (_u: string | URL | Request, init?: RequestInit) => {
        posts.push(JSON.parse(String(init?.body)));
        return new Response("ok");
      }) as typeof fetch,
      clock: () => now,
    });
    ix = await testCtx(t, scenarioReader(), {
      alerts: new AlertBook(sink, alertStore(t.sql), "indexer", log),
    });
    installDerived(ix);
    await ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs: scenarioLogs() });
    // The scenario's guardian void has a test of its own below.
    await t.sql`update config_events set kind = 'held back' where kind = 'GuardianVoided'`;
    await bundleJob.run(ix);
    ix.heads = { primary: BigInt(S.lastBlock), secondary: BigInt(S.lastBlock) };
  });
  afterAll(async () => {
    await t?.drop();
  });

  test("a calm day raises nothing", async () => {
    const beats: string[] = [];
    ix.beat = (part) => beats.push(part);
    await cheap.run(ix);
    expect(await open()).toEqual([]);
    expect(beats).toEqual(["checks"]);
    // Without its database a run completes nothing, and gives no sign of life.
    const gone = { ...ix, sql: Object.assign(() => Promise.reject(new Error("gone")), ix.sql) };
    await cheap.run(gone as never).catch(() => {});
    expect(beats).toEqual(["checks"]);
    ix.beat = undefined;
  });

  test("a void by the guardian is posted once, with the market and the reason's hash, and is over after a day", async () => {
    await t.sql`update config_events set kind = 'GuardianVoided' where kind = 'held back'`;
    const [event] = await t.sql`select args from config_events where kind = 'GuardianVoided'`;
    const { market, reasonHash } = (
      event as unknown as {
        args: { market: string; reasonHash: string };
      }
    ).args;
    await cheap.run(ix);
    now += 7_200;
    await cheap.run(ix);
    expect(await open()).toEqual([`guardianVoid:${market}:critical`]);
    const post = posts.filter(
      (p) => p.alert === `guardianVoid:${market}` || p.alert === "guardianVoid",
    );
    expect(post.length).toBe(1);
    expect(JSON.stringify(post)).toContain(reasonHash);
    expect(reasonHash).toMatch(/^0x[0-9a-f]{64}$/);
    await t.sql`update config_events set ts = ts - interval '2 days' where kind = 'GuardianVoided'`;
    await cheap.run(ix);
    expect(await open()).toEqual([]);
  });

  test("head gap with a stub second RPC fires and resolves; the webhook posts once per key per hour", async () => {
    ix.heads = { primary: 100n, secondary: 70n, apart: 16 };
    await cheap.run(ix);
    await cheap.run(ix);
    expect(await open()).toEqual(["headGap:warn"]);
    expect(posts.filter((p) => p.alert === "headGap").length).toBe(1);
    now += 3_600;
    await cheap.run(ix);
    expect(posts.filter((p) => p.alert === "headGap").length).toBe(2);
    ix.heads = { primary: 100n, secondary: 95n, apart: 1 };
    await cheap.run(ix);
    expect(await open()).toEqual([]);
  });

  test("pool solvency with a stub balance", async () => {
    pool.usdgBalance = 999n;
    await cheap.run(ix);
    expect(await open()).toEqual(["poolSolvency:usdg:critical"]);
    pool.usdgBalance = 1_000n;
    await cheap.run(ix);
    expect(await open()).toEqual([]);
  });

  test("I1 and I2 against a stub market, through the sweep; stored with the codes i1 and i2", async () => {
    markets = [
      {
        address: S.m0,
        state: 0,
        cash: 100n,
        liability: 101n,
        feeEscrow: 5n,
        paidOut: 0n,
        balance: 104n,
      },
    ];
    await t.sql`update markets set swept = false where address = ${bytes(S.m0)}`;
    await sweep.run(ix);
    expect(await open()).toEqual([`i1:${S.m0}:critical`, `i2:${S.m0}:critical`]);
    const codes =
      await t.sql`select code from alerts where source = 'monitor' and resolved_at is null order by code`;
    expect(codes.map((r) => r.code)).toEqual(["i1", "i2"]);
    markets = [
      {
        address: S.m0,
        state: 0,
        cash: 100n,
        liability: 100n,
        feeEscrow: 5n,
        paidOut: 0n,
        balance: 105n,
      },
    ];
    await sweep.run(ix);
    expect(await open()).toEqual([]);
  });

  test("a recompute mismatch on an altered bundle is critical and clears", async () => {
    await t.sql`update proof_bundles set recompute_ok = false`;
    await cheap.run(ix);
    expect(await open()).toEqual([`recompute:${S.token}:${S.day}:critical`]);
    await t.sql`update proof_bundles set recompute_ok = true`;
    await cheap.run(ix);
    expect(await open()).toEqual([]);
  });

  test("an incomplete bundle and a failed verification are warn; a settled day below level 2 is a separate warn; none is a mismatch", async () => {
    const [orig] = await t.sql`select recompute_ok, verify_ok, level from proof_bundles`;
    expect(orig?.level).toBe(2);
    await t.sql`update proof_bundles set recompute_ok = null, verify_ok = false, level = 0`;
    await cheap.run(ix);
    expect(await open()).toEqual([`proofUnverifiable:${S.token}:${S.day}:warn`]);
    await t.sql`update proof_bundles set recompute_ok = ${orig?.recompute_ok}, verify_ok = false, level = 2`;
    await cheap.run(ix);
    expect(await open()).toEqual([`proofUnverifiable:${S.token}:${S.day}:warn`]); // ok = false at level 2
    await t.sql`update proof_bundles set verify_ok = true, level = 1`;
    await cheap.run(ix);
    expect(await open()).toEqual([`proofLevel:${S.token}:${S.day}:warn`]); // rule-checked only: a shortfall
    await t.sql`update proof_bundles set level = ${orig?.level}`;
    await cheap.run(ix);
    expect(await open()).toEqual([]);
  });

  test("a new deposit cap is told once and for a day; a closing is critical, whoever made it", async () => {
    const head = (await ix.reader.block(BigInt(S.lastBlock))).timestamp;
    const event = (n: number, cap: string, ago: number) =>
      t.sql`insert into config_events (tx, log_index, block, block_hash, ts, contract, kind, args)
        select decode(lpad(to_hex(${n}::int), 64, '0'), 'hex'), 0, ${n}, block_hash,
          to_timestamp(${String(head - ago)}::double precision), contract, 'DepositCapSet',
          ${JSON.stringify({ cap })}::text::jsonb from config_events limit 1`;
    const key = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
    await event(700_001, "10000000000", 60);
    await cheap.run(ix);
    expect(await open()).toEqual([`depositCapSet:${key(700_001)}:warn`]);
    const [row] = await t.sql`select msg from alerts where code = 'depositCapSet'`;
    expect(row?.msg).toContain("worth up to 10000 USDC");
    await event(700_002, "0", 30);
    await cheap.run(ix);
    await cheap.run(ix);
    expect(await open()).toEqual([
      `depositCapSet:${key(700_001)}:warn`,
      `depositsClosed:${key(700_002)}:critical`,
    ]);
    expect(posts.filter((p) => p.alert === `depositsClosed:${key(700_002)}`)).toHaveLength(1);
    await t.sql`update config_events set ts = ts - interval '1 day' where kind = 'DepositCapSet'`;
    await cheap.run(ix);
    expect(await open()).toEqual([]);
    await t.sql`delete from config_events where kind = 'DepositCapSet'`;
  });

  test("void rates and the safety stops from settled days", async () => {
    await t.sql`insert into settlements (token, day_id, kind, day_void, final)
      select ${bytes(S.token)}, d, 0, case when d >= ${S.day + 3}::int then 6 else 0 end, true
      from generate_series(${S.day + 1}::int, ${S.day + 5}::int) d`;
    await cheap.run(ix);
    expect(await open()).toEqual(["dayVoidStop:critical", "dayVoids7d:warn"]);
    await t.sql`update settlements set day_void = 0 where day_id > ${S.day}`;
    await cheap.run(ix);
    expect(await open()).toEqual([]);
    await t.sql`delete from settlements where day_id > ${S.day}`;
  });

  test("three days with one tie of three stocks raise nothing; with one missing price of three, the stop", async () => {
    await t.sql`insert into settlements (token, day_id, kind, day_void, final)
      select decode(lpad(to_hex(i), 40, '0'), 'hex'), d, 0, 0, true
      from generate_series(${S.day + 1}::int, ${S.day + 3}::int) d, generate_series(1, 3) i`;
    const [m] =
      await t.sql`select state, void_reason, day_id from markets where address = ${bytes(S.m2)}`;
    // A tie voids the market; the stock's day has its price.
    await t.sql`update markets set state = 2, void_reason = 3, day_id = ${S.day + 3} where address = ${bytes(S.m2)}`;
    await cheap.run(ix);
    expect(await open()).toEqual([]);
    await t.sql`update settlements set day_void = 6
      where day_id > ${S.day} and token = decode(lpad(to_hex(1), 40, '0'), 'hex')`;
    await cheap.run(ix);
    expect(await open()).toEqual(["dayVoidStop:critical", "dayVoids7d:warn"]);
    await t.sql`update markets set state = ${m?.state}, void_reason = ${m?.void_reason}, day_id = ${m?.day_id}
      where address = ${bytes(S.m2)}`;
    await t.sql`delete from settlements where day_id > ${S.day}`;
    await cheap.run(ix);
    expect(await open()).toEqual([]);
  });

  test("void loss over 5 trading days", async () => {
    await t.sql`update markets set state = 2, swept = true, swept_to_pool = 1000000000 where address = ${bytes(S.m2)}`;
    await cheap.run(ix);
    expect(await open()).toEqual(["voidLossStop:critical"]);
    await t.sql`update markets set swept_to_pool = 1900000000 where address = ${bytes(S.m2)}`;
    await cheap.run(ix);
    expect(await open()).toEqual([]);
  });

  test("a listed day with no final close 10 minutes after the bell", async () => {
    const stub = ix.reader as ReturnType<typeof scenarioReader>;
    stub.state.dayInfos.set(`${S.token}|${S.day + 7}`, {
      ...(stub.state.dayInfos.get(`${S.token}|${S.day}`) as object),
      markets: [A(0xa200)],
      closeTs: S.close + 7 * 86_400,
    } as never);
    stub.state.configs.set(A(0xa200), {
      ...(stub.state.configs.get(S.m0) as object),
      dayId: S.day + 7,
    } as never);
    await ingestPage(ix, {
      from: BigInt(S.lastBlock + 1),
      to: 60_000n,
      logs: [
        fakeLog(
          marketFactoryAbi,
          "DayListed",
          {
            token: S.token,
            dayId: S.day + 7,
            refPrice8: 1n,
            refRoundId: 0n,
            multiplier: 10n ** 18n,
            markets: [A(0xa200)],
          },
          { address: S.c.factory, block: 41, logIndex: 0 },
        ),
      ],
    });
    await cheap.run(ix);
    expect(await open()).toContain(`lateSettlement:${S.token}:${S.day + 7}:critical`);
  });

  test("a trade at or after haltTs is stored and its finding is a critical alert", async () => {
    const r = await ingestPage(ix, {
      from: 60_001n,
      to: 60_002n,
      logs: [
        fakeLog(
          iLMSRMarketAbi,
          "Trade",
          {
            owner: S.bob,
            outcome: 0,
            isBuy: true,
            shares: 1n,
            gross: 1n,
            fee: 0n,
            builder: A(0),
            pricesWad: [1n, 1n],
          },
          { address: S.m0, block: 60_001, logIndex: 0 },
        ),
      ],
    });
    for (const f of r.findings) await ix.alerts.raise(f.code, f.key, f.msg, f.detail);
    const rows = await t.sql`select code, severity from alerts where code = 'lateTrade'`;
    expect(Array.from(rows)).toEqual([{ code: "lateTrade", severity: "critical" }]);
  });
});
