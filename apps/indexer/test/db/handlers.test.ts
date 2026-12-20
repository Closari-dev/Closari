import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { iLMSRMarketAbi, marketFactoryAbi } from "@closari/core";
import { CHANNEL } from "@closari/db";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import { ingestPage } from "../../src/ingest.ts";
import type { DayInfoRead, MarketConfigRead } from "../../src/reader.ts";
import {
  A,
  fakeLog,
  SCENARIO as S,
  scenarioLogs,
  scenarioReader,
  testCtx,
} from "../support/index.ts";

const counts = async (t: TestDb) => {
  const tables = [
    "config_events",
    "listings",
    "market_skips",
    "markets",
    "market_events",
    "trades",
    "price_points",
    "claim_events",
    "settlement_submissions",
    "cross_checks",
    "settlement_finals",
    "pool_events",
    "fee_distributions",
    "router_events",
    "staking_events",
  ];
  const out: Record<string, number> = {};
  for (const name of tables)
    out[name] = Number((await t.sql.unsafe(`select count(*)::int as n from ${name}`))[0]?.n);
  return out;
};
const EXPECTED = {
  config_events: 11,
  listings: 1,
  market_skips: 1,
  markets: 3,
  market_events: 4,
  trades: 4,
  price_points: 9,
  claim_events: 2,
  settlement_submissions: 2,
  cross_checks: 1,
  settlement_finals: 2,
  pool_events: 10,
  fee_distributions: 1,
  router_events: 5,
  staking_events: 3,
};

describe.skipIf(noPg())("event handlers (spec §4 into §5.1)", () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.drop();
  });

  test("every event lands in its rows; the unknown market's trade is dropped; notifies after commit", async () => {
    const got: string[] = [];
    const sub = await t.sql.listen(CHANNEL, (p) => got.push(p));
    const ix = await testCtx(t, scenarioReader());
    const r = await ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs: scenarioLogs() });
    expect(r.dropped).toBe(1);
    expect(await counts(t)).toEqual(EXPECTED);
    const [cur] = await t.sql`select block from indexer_cursor where stream = 'main'`;
    expect(Number(cur?.block)).toBe(S.lastBlock);
    await Bun.sleep(100);
    const types = got.map((p) => JSON.parse(p).type);
    expect(types.filter((x) => x === "trade").length).toBe(4);
    expect(types.filter((x) => x === "prices").length).toBe(4);
    expect(types.filter((x) => x === "market").length).toBe(3);
    expect(types.filter((x) => x === "settlement").length).toBe(4);
    await sub.unlisten();
  });

  test("replaying the same page adds nothing (D14)", async () => {
    const ix = await testCtx(t, scenarioReader());
    await ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs: scenarioLogs() });
    expect(await counts(t)).toEqual(EXPECTED);
  });

  test("row details: skip reason 5 labelled, listing snapshot, trade columns, stored reads", async () => {
    const [skip] = await t.sql`select slot, reason, label from market_skips`;
    expect(skip).toEqual({ slot: 1, reason: 5, label: "UPDOWN_AFTER_OPEN" });
    const [l] = await t.sql`select skipped, markets from listings`;
    expect(l?.skipped).toEqual([{ slot: 1, reason: 5, label: "UPDOWN_AFTER_OPEN" }]);
    expect(((l?.markets ?? []) as string[])[1]).toBe(A(0));
    const [asset] =
      await t.sql`select args->>'ticker' as ticker, args->>'tickerSource' as src from config_events where kind = 'AssetSet'`;
    expect(asset).toEqual({ ticker: "NVDA", src: "local" });
    const [q] =
      await t.sql`select request_id::text as id, encode(receiver, 'hex') as r from pool_events where kind = 'withdrawQueued'`;
    expect(q).toEqual({ id: "1", r: S.receiver.slice(2).toLowerCase() });
    const [res] =
      await t.sql`select args->'claimables' as c from market_events where kind = 'Resolved' and market = ${Buffer.from(S.m0.slice(2), "hex")}`;
    expect(res?.c).toEqual({ [S.alice.toLowerCase()]: "15000000", [S.bob.toLowerCase()]: "0" });
    const [bc] =
      await t.sql`select args->'flags' as f from router_events where kind = 'BuilderClaimed'`;
    expect(bc?.f).toEqual({ [S.m0]: true });
    const builders =
      await t.sql`select encode(builder, 'hex') as b from trades where builder is not null`;
    expect(builders.length).toBe(1);
  });

  test("a NoMarketsOpened day leaves no rows (D+1 was only skipped, never listed)", async () => {
    const rows = await t.sql`select * from listings where day_id = ${S.day + 1}`;
    expect(rows.length).toBe(0);
  });

  test("a trade at or after haltTs is stored and raises lateTrade (I7)", async () => {
    const ix = await testCtx(t, scenarioReader());
    const late = 3_000; // T0 + 36,000 s is after haltTs = close − 600
    const r = await ingestPage(ix, {
      from: BigInt(S.lastBlock + 1),
      to: BigInt(late),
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
          { address: S.m0, block: late, logIndex: 0 },
        ),
      ],
    });
    expect(r.findings.map((f) => f.code)).toEqual(["lateTrade"]);
    expect((await t.sql`select count(*)::int as n from trades`)[0]?.n).toBe(5);
  });

  test("a DayListed for a token never seen in AssetSet raises startBlockAfterAssets", async () => {
    const stub = scenarioReader();
    stub.state.dayInfos.set(`${S.token2}|${S.day}`, {
      ...(stub.state.dayInfos.get(`${S.token}|${S.day}`) as DayInfoRead),
      markets: [A(0xa100)],
    });
    stub.state.configs.set(A(0xa100), {
      ...(stub.state.configs.get(S.m0) as MarketConfigRead),
      token: S.token2,
    });
    const ix = await testCtx(t, stub);
    const r = await ingestPage(ix, {
      from: 3_001n,
      to: 3_002n,
      logs: [
        fakeLog(
          marketFactoryAbi,
          "DayListed",
          {
            token: S.token2,
            dayId: S.day,
            refPrice8: 1n,
            multiplier: 10n ** 18n,
            markets: [A(0xa100)],
          },
          { address: S.c.factory, block: 3_001, logIndex: 0 },
        ),
      ],
    });
    expect(r.findings.map((f) => f.key)).toEqual([`startBlockAfterAssets:${S.token2}`]);
  });
});
