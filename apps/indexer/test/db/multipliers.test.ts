// A stock token's multiplier or pause that changes, the days that are left out, and the guardian's skip.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { calendar, type leftOut, type steps } from "@closari/core";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import type { Address, Log } from "viem";
import type { IndexerCtx } from "../../src/context.ts";
import { installDerived } from "../../src/derived/install.ts";
import { marketFilter } from "../../src/events.ts";
import { ingestPage } from "../../src/ingest.ts";
import {
  missingFinding,
  multiplierFindings,
  multipliersJob,
} from "../../src/monitor/multipliers.ts";
import type { SessionToken } from "../../src/monitor/next-listing.ts";
import { unlistedSessions } from "../../src/monitor/next-listing.ts";
import { openQuestionFindings, skipFindings } from "../../src/monitor/steps.ts";
import {
  A,
  CONTRACTS,
  SCENARIO as S,
  scenarioLogs,
  scenarioReader,
  testCtx,
} from "../support/index.ts";

const E18 = 10n ** 18n;
const DAY = 86_400;
const STOCK = A(0x5c);
const VIEW = A(1);
const stocks = [
  { ticker: "AAA", symbol: "AAAc", token: STOCK, view: null, feed: STOCK },
] as leftOut.LeftOutLists["stocks"];
const DATE = calendar.isoOf(S.day);
const lists = (day = DATE): leftOut.LeftOutLists => ({
  stocks,
  days: [
    { ticker: "AAA", day, reason: "dividend payment", source: "https://x.example", lookedUp: "x" },
  ],
  open: [
    {
      ticker: "AAA",
      reason: "split",
      since: "2026-01-01",
      note: "Look at the news.",
      source: "https://x.example",
      lookedUp: "x",
    },
  ],
});

describe("skipFindings", () => {
  const bell = S.open - 17.5 * 3_600;
  const row = (over: Partial<SessionToken> = {}): SessionToken => ({
    token: VIEW,
    ticker: "AAA",
    dayId: S.day,
    openTs: S.open,
    closeTs: S.close,
    prevCloseTs: bell,
    earlyClose: false,
    skipped: false,
    listed: false,
    since: 0,
    ...over,
  });
  const views = new Map([[VIEW, STOCK]]);
  const find = (now: number, over = {}) => skipFindings([row(over)], views, now, lists())[0];

  test("asks the guardian once a day from eight days before, and every hour in the last day before the bell", () => {
    const early = find(bell - 5 * DAY);
    expect(early).toMatchObject({ code: "daySkipNeeded", once: true });
    expect(early?.msg).toContain("anybody can list it");
    expect(early?.detail).toMatchObject({
      reason: "dividend payment",
      skipBefore: new Date(bell * 1_000).toISOString(),
    });
    // Another key on another day: it is said again.
    expect(find(bell - 4 * DAY)?.key).not.toBe(early?.key);
    expect(find(bell - 3_600)).toMatchObject({ once: false });
    expect(find(bell - 3_600)?.key).toBe(find(bell - 7_200)?.key as string);
  });

  test("ends only with the skip on the factory; a listing all the same is said too", () => {
    expect(find(bell + 60)).toBeDefined();
    expect(find(bell + 60, { skipped: true })).toBeUndefined();
    expect(find(bell + 60, { listed: true })?.msg).toContain("is listed although");
    expect(find(S.open)).toBeUndefined();
    // A day that is not on the list asks for nothing.
    expect(find(bell, { dayId: S.day + 1 })).toBeUndefined();
  });

  test("a day that is left out is no missed listing", () => {
    const missed = (l: leftOut.LeftOutLists) =>
      unlistedSessions([row()], false, S.open - 3_000, new Map(), [], views, l);
    expect(missed({ days: [] })).toHaveLength(1);
    expect(missed(lists())).toEqual([]);
  });
});

test("an open question comes back once a week, for listed stocks only", () => {
  const ask = (now: number, ticker = "AAA") =>
    openQuestionFindings([{ token: VIEW, ticker }], now, lists());
  const [a] = ask(S.open);
  expect(a).toMatchObject({ code: "leftOutOpen", once: true });
  expect(a?.msg).toContain("Look at the news.");
  expect(ask(S.open + 7 * DAY)[0]?.key).not.toBe(a?.key as string);
  expect(ask(S.open, "BBB")).toEqual([]);
});

describe("multiplierFindings", () => {
  const s = { token: VIEW, ticker: "AAA" };
  const day = { token: VIEW, dayId: S.day, multiplier: E18, markets: [A(2)], openTs: S.open };
  const next = 1_000_700_000_000_000_000n;
  test("every unsettled day with another multiplier, whether or not the change was seen", () => {
    for (const before of [null, E18, next]) {
      const [f, ...rest] = multiplierFindings(s, next, before, [day], S.open - 60);
      expect(rest).toEqual([]);
      expect(f).toMatchObject({
        code: "multiplierChanged",
        detail: { from: "1", to: "1.0007", changeBps: 7, markets: [A(2)] },
      });
    }
    expect(multiplierFindings(s, E18, E18, [day], S.open)).toEqual([]);
  });
  test("a change without such a day is one line; the earliest look at a stock is no change", () => {
    expect(multiplierFindings(s, next, E18, [], 0)).toMatchObject([{ code: "multiplierStep" }]);
    expect(multiplierFindings(s, next, null, [], 0)).toEqual([]);
  });
});

test("a change on a day that the list does not have says that the list lacks something", () => {
  const s = { token: VIEW, stockToken: STOCK, ticker: "AAA" };
  expect(missingFinding(s, "multiplier", S.open + 60, lists())).toBeNull();
  // 23:30 in New York is the next day in UTC, and still the same trading day.
  const late = S.close + 7.5 * 3_600;
  expect(missingFinding(s, "pause", late, lists())).toBeNull();
  expect(missingFinding(s, "pause", S.open + 60, { stocks, days: [] })).toMatchObject({
    code: "leftOutIncomplete",
    detail: { day: DATE, what: "pause" },
  });
});

describe("marketFilter", () => {
  const listings = scenarioLogs().filter((l) => marketFilter(CONTRACTS, [], [l]).address?.length);
  test("the markets that are known, and those that the factory lists in the same page", () => {
    expect(listings.length).toBeGreaterThan(0);
    const all = marketFilter(CONTRACTS, [A(0x99)], scenarioLogs()).address ?? [];
    expect(all[0]).toBe(A(0x99));
    expect(all.length).toBeGreaterThan(1);
    expect(new Set(all).size).toBe(all.length);
  });
  test("a listing of another contract counts for nothing; one that does not decode stops the page", () => {
    const l = listings[0] as Log;
    expect(marketFilter(CONTRACTS, [], [{ ...l, address: A(0x77) }]).address).toEqual([]);
    expect(() => marketFilter(CONTRACTS, [], [{ ...l, data: "0x12" }])).toThrow();
  });
});

describe.skipIf(noPg())("the job", () => {
  let t: TestDb;
  let ix: IndexerCtx;
  beforeAll(async () => {
    t = await freshDatabase();
    ix = await testCtx(t, scenarioReader());
    installDerived(ix);
    await ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs: scenarioLogs() });
    ix.heads = { primary: BigInt(S.lastBlock), secondary: null };
  });
  afterAll(async () => {
    await t?.drop();
  });

  test("a change is told once and survives a restart; a pause and a read that fails are told apart", async () => {
    const said: steps.StepState = { uiMultiplier: E18, newUIMultiplier: E18, effectiveAt: 0n };
    const chain = {
      fails: false,
      paused: false,
      now: said,
      steps: async (_: Address) => {
        if (chain.fails) throw new Error("no answer");
        return chain.now;
      },
      oraclePaused: async (_: Address) => chain.paused,
    };
    const run = () => multipliersJob(chain, { days: [], open: [] }).run(ix);
    const codes = async (open = false) =>
      (
        await t.sql`select code from alerts where code in ('multiplierChanged', 'multiplierStep', 'leftOutIncomplete')
          and (resolved_at is null or not ${open}) order by code, key`
      ).map((r) => r.code as string);
    await run();
    const start = await codes();
    chain.now = { ...said, uiMultiplier: 3n * E18, newUIMultiplier: 3n * E18 };
    await run();
    await run();
    const after = await codes();
    expect(after.filter((c) => c === "leftOutIncomplete")).toHaveLength(
      start.filter((c) => c === "leftOutIncomplete").length + 1,
    );
    expect(after.length).toBeGreaterThan(start.length);
    // Another process starts from what the database knows.
    await multipliersJob(chain, { days: [], open: [] }).run(ix);
    expect(await codes()).toEqual(after);
    chain.paused = true;
    await run();
    expect((await codes()).filter((c) => c === "leftOutIncomplete")).toHaveLength(
      after.filter((c) => c === "leftOutIncomplete").length + 1,
    );
    // A token that does not answer ends nothing, and the job says that it failed.
    const open = await codes(true);
    chain.fails = true;
    await expect(run()).rejects.toThrow("no answer");
    expect(await codes(true)).toEqual(open);
  });

  test("a stock behind a view keeps both addresses in the table", async () => {
    const d = await freshDatabase();
    try {
      const reader = scenarioReader();
      reader.stockToken = async () => STOCK;
      const c = await testCtx(d, reader);
      installDerived(c);
      await ingestPage(c, { from: 1n, to: BigInt(S.lastBlock), logs: scenarioLogs() });
      const [a] = await d.sql`select encode(stock_token, 'hex') as s from assets limit 1`;
      expect(`0x${a?.s}`).toBe(STOCK.toLowerCase());
    } finally {
      await d.drop();
    }
  });
});
