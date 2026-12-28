import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { feeRouterAbi, iLMSRMarketAbi, marketFactoryAbi, settlementOracleAbi } from "@closari/core";
import { CHANNEL } from "@closari/db";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import { installDerived } from "../../src/derived/install.ts";
import { ingestPage } from "../../src/ingest.ts";
import type { DayInfoRead, MarketConfigRead } from "../../src/reader.ts";
import {
  A,
  fakeLog,
  SCENARIO as S,
  scenarioExpiredLogs,
  scenarioLogs,
  scenarioReader,
  seedScenario,
  testCtx,
  waitFor,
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
    "close_settlements",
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
  close_settlements: 1,
  settlement_finals: 1,
  pool_events: 11,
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
    const count = (x: string) => got.filter((p) => JSON.parse(p).type === x).length;
    await waitFor(
      () =>
        count("trade") >= 4 &&
        count("prices") >= 4 &&
        count("market") >= 3 &&
        count("settlement") >= 1,
      "the notifications",
    );
    const types = got.map((p) => JSON.parse(p).type);
    expect(types.filter((x) => x === "trade").length).toBe(4);
    expect(types.filter((x) => x === "prices").length).toBe(4);
    expect(types.filter((x) => x === "market").length).toBe(3);
    expect(types.filter((x) => x === "settlement").length).toBe(1);
    expect(got.map((p) => JSON.parse(p)).find((m) => m.type === "settlement")).toMatchObject({
      final: true,
      dayVoid: "NONE",
      price8: S.closePrice8.toString(),
      roundId: S.closeRound.toString(),
    });
    await sub.unlisten();
  });

  test("an expired day's message has no price and no round, as its row has none", async () => {
    const d = await freshDatabase();
    try {
      const got: string[] = [];
      const sub = await d.sql.listen(CHANNEL, (p) => got.push(p));
      const ix = await testCtx(d, scenarioReader());
      installDerived(ix);
      await ingestPage(ix, {
        from: 1n,
        to: BigInt(S.lastBlock),
        logs: scenarioExpiredLogs(),
      });
      const message = () => got.map((p) => JSON.parse(p)).find((m) => m.type === "settlement");
      await waitFor(() => message() !== undefined, "the settlement message");
      expect(message()).toMatchObject({
        final: true,
        dayVoid: "NO_PRICE",
        price8: null,
        roundId: null,
      });
      expect([...(await d.sql`select price8, round_id from settlements`)]).toEqual([
        { price8: null, round_id: null },
      ]);
      await sub.unlisten();
    } finally {
      await d.drop();
    }
  });

  test("a read that fails starts the page again, and not the reads that were answered", async () => {
    const d = await freshDatabase();
    try {
      const r = scenarioReader();
      const asked: string[] = [];
      const claimable = r.claimable;
      let down = true;
      r.claimable = async (m, a, block) => {
        asked.push(`${m}|${a}`);
        if (down && a === S.bob) throw new Error("no answer");
        return claimable(m, a, block);
      };
      const ix = await testCtx(d, r);
      const page = { from: 1n, to: BigInt(S.lastBlock), logs: scenarioLogs() };
      await expect(ingestPage(ix, page)).rejects.toThrow("no answer");
      expect(asked).toContain(`${S.m0}|${S.alice}`);
      down = false;
      await ingestPage(ix, page);
      expect(asked.filter((x) => x === `${S.m0}|${S.alice}`)).toHaveLength(1);
      const [res] =
        await d.sql`select args->'claimables' as c from market_events where kind = 'Resolved' and market = ${Buffer.from(S.m0.slice(2), "hex")}`;
      expect(res?.c).toEqual({ [S.alice.toLowerCase()]: "15000000", [S.bob.toLowerCase()]: "0" });
    } finally {
      await d.drop();
    }
  });

  test("replaying the same page adds nothing (D14)", async () => {
    const ix = await testCtx(t, scenarioReader());
    await ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs: scenarioLogs() });
    expect(await counts(t)).toEqual(EXPECTED);
  });

  test("row details: skip reason 1 labelled, listing snapshot, trade columns, stored reads", async () => {
    const [skip] = await t.sql`select slot, reason, label from market_skips`;
    expect(skip).toEqual({ slot: 1, reason: 1, label: "STRIKE_COLLAPSED" });
    const [l] =
      await t.sql`select skipped, markets, tie_band_bps, ref_round_id::text as r from listings`;
    expect(l?.skipped).toEqual([{ slot: 1, reason: 1, label: "STRIKE_COLLAPSED" }]);
    expect([l?.tie_band_bps, l?.r]).toEqual([50, S.refRound.toString()]);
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

  test("a NoMarketsOpened day: every slot skipped, no DayListed, so skips but no listing and no markets", async () => {
    const d = await freshDatabase();
    try {
      const ix = await testCtx(d, scenarioReader());
      const day = S.day + 1;
      await ingestPage(ix, {
        from: 1n,
        to: 6n,
        logs: [0, 1, 2, 3].map((slot) =>
          fakeLog(
            marketFactoryAbi,
            "MarketSkipped",
            { token: S.token, dayId: day, index: slot, reason: 1 },
            { address: S.c.factory, block: 5, logIndex: slot },
          ),
        ),
      });
      expect(
        (await d.sql`select count(*)::int as n from market_skips where day_id = ${day}`)[0]?.n,
      ).toBe(4);
      expect(
        (await d.sql`select count(*)::int as n from listings where day_id = ${day}`)[0]?.n,
      ).toBe(0);
      expect((await d.sql`select count(*)::int as n from markets`)[0]?.n).toBe(0);
    } finally {
      await d.drop();
    }
  });

  test("a booked transfer is stored with its amount and no shares", async () => {
    const rows = await t.sql`
      select block::int as block, assets::text as assets, shares, account from pool_events
      where kind = 'transferBooked'`;
    expect([...rows]).toEqual([{ block: 18, assets: "500000000", shares: null, account: null }]);
  });

  test("a trade at or after haltTs is stored and raises lateTrade (I7)", async () => {
    const ix = await testCtx(t, scenarioReader());
    const late = 750; // T0 + 9,000 s is the open: haltTs, the earliest second without trading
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
    // The finding is an alert row committed with the page (nothing raised it through the alert book).
    const [al] =
      await t.sql`select code, severity, source, count from alerts where code = 'lateTrade'`;
    expect(al).toEqual({ code: "lateTrade", severity: "critical", source: "indexer", count: 1 });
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
            refRoundId: 0n,
            multiplier: 10n ** 18n,
            markets: [A(0xa100)],
          },
          { address: S.c.factory, block: 3_001, logIndex: 0 },
        ),
      ],
    });
    expect(r.findings.map((f) => f.key)).toEqual([`startBlockAfterAssets:${S.token2}`]);
  });

  test("a huge answer and an out-of-range updatedAt in CloseSettled do not stop ingestion", async () => {
    const d = await freshDatabase();
    try {
      const ix = await testCtx(d, scenarioReader());
      const huge = -(2n ** 200n);
      await ingestPage(ix, {
        from: 1n,
        to: 9n,
        logs: [
          fakeLog(
            settlementOracleAbi,
            "CloseSettled",
            {
              token: S.token,
              dayId: S.day,
              roundId: 2n ** 79n,
              answer: huge,
              updatedAt: 2n ** 60n,
              latestRoundId: 1n,
              dayVoid: 8,
            },
            { address: S.c.oracle, block: 8, logIndex: 0 },
          ),
        ],
      });
      const [r] =
        await d.sql`select answer::text as a, updated_at, round_id::text as id from close_settlements`;
      expect(r).toEqual({ a: huge.toString(), updated_at: null, id: (2n ** 79n).toString() });
    } finally {
      await d.drop();
    }
  });

  test("a withdrawal request and a day listing that cannot be read are stored flagged, with a warning, never as zeros", async () => {
    const d = await freshDatabase();
    try {
      const stub = scenarioReader();
      stub.state.requests.set(1n, {
        available: false,
        owner: null,
        requestedAt: null,
        receiver: null,
        shares: null,
      });
      stub.state.dayInfos.set(`${S.token}|${S.day}`, {
        available: false,
        createdTs: null,
        openTs: null,
        closeTs: null,
        tieBandBps: null,
        refRoundId: null,
        clFeed: null,
        multiplierSnapshot: null,
        refPrice8: null,
        markets: [S.m0, A(0), S.m2, S.m3],
      });
      const ix = await testCtx(d, stub);
      await ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs: scenarioLogs() });
      const [q] =
        await d.sql`select receiver is null as r, requested_at is null as t, reads_unavailable as f from pool_events where kind = 'withdrawQueued'`;
      expect(q).toEqual({ r: true, t: true, f: true });
      const [l] =
        await d.sql`select tie_band_bps is null as p, created_ts is null as c, reads_unavailable as f from listings`;
      expect(l).toEqual({ p: true, c: true, f: true });
      const al =
        await d.sql`select severity from alerts where code = 'readUnavailable' order by key`;
      expect(al.map((x) => x.severity)).toEqual(["warn", "warn"]);
      const [ok] = await d.sql`select count(*)::int as n from pool_events where reads_unavailable`;
      expect(ok?.n).toBe(1);
    } finally {
      await d.drop();
    }
  });

  test("a failed page leaves no market or ticker behind in memory", async () => {
    const d = await freshDatabase();
    try {
      const stub = scenarioReader();
      stub.state.configs.delete(S.m2); // the second market's read fails after the earlier one was learned
      const ix = await testCtx(d, stub);
      await expect(
        ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs: scenarioLogs() }),
      ).rejects.toThrow(/no config/);
      expect(ix.known.markets.size).toBe(0);
      expect(ix.tickers.has(S.token)).toBe(false);
      expect((await d.sql`select count(*)::int as n from config_events`)[0]?.n).toBe(0);
    } finally {
      await d.drop();
    }
  });

  test("BuilderClaimed counts only trades and distributions before it, whatever the page boundaries", async () => {
    const d = await freshDatabase();
    try {
      const ix = await seedScenario(d);
      const later = (block: number) => block;
      await ingestPage(ix, {
        from: BigInt(S.lastBlock + 1),
        to: 60n,
        logs: [
          fakeLog(
            feeRouterAbi,
            "BuilderClaimed",
            { builder: S.builder, amount: 5n },
            { address: S.c.router, block: later(50), logIndex: 0 },
          ),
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
              builder: S.builder,
              pricesWad: [1n, 1n, 1n],
            },
            { address: S.m2, block: 51, logIndex: 0 },
          ),
          fakeLog(
            feeRouterAbi,
            "Distributed",
            {
              market: S.m2,
              total: 1n,
              toPool: 1n,
              toTreasury: 0n,
              toBounty: 0n,
              toBuilders: 0n,
              builderlessToPool: 0n,
            },
            { address: S.c.router, block: 52, logIndex: 0 },
          ),
        ],
      });
      const rows =
        await d.sql`select args->'flags' as f from router_events where kind = 'BuilderClaimed' order by block`;
      // Both claims saw only m0 (the second claim, in the scenario page, predates m2's trade and distribution).
      expect(rows.map((r) => Object.keys(r.f as object))).toEqual([[S.m0], [S.m0]]);
    } finally {
      await d.drop();
    }
  });
});
