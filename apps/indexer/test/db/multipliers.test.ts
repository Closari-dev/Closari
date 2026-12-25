// A stock token's multiplier or pause that changes, the days that are left out, and the guardian's skip.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { calendar, type leftOut, type steps } from "@closari/core";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import type { Address, Log } from "viem";
import type { IndexerCtx } from "../../src/context.ts";
import { installDerived } from "../../src/derived/install.ts";
import { marketFilter } from "../../src/events.ts";
import { ingestPage } from "../../src/ingest.ts";
import { chainTimeJob, clockFinding, lateFinding } from "../../src/monitor/chain-time.ts";
import {
  missingFinding,
  multiplierFindings,
  multipliersJob,
} from "../../src/monitor/multipliers.ts";
import {
  nextListingJob,
  type SessionToken,
  unlistedSessions,
} from "../../src/monitor/next-listing.ts";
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

describe("the chain's time against real time", () => {
  const at = (iso: string) => Date.parse(iso) / 1_000;
  const open = at("2026-12-28T14:30:00Z");
  test("a warning from ten seconds on, critical from a minute on, with what the guardian can do", () => {
    const noon = at("2026-12-26T17:00:00Z");
    expect(lateFinding(noon - 10, noon, [])).toBeNull();
    expect(lateFinding(noon - 11, noon, [])?.code).toBe("chainLate");
    const f = lateFinding(noon - 60, noon, [A(2)]);
    expect(f).toMatchObject({ code: "chainVeryLate", detail: { seconds: 60, markets: [A(2)] } });
    expect(f?.msg).toContain("void the open markets");
  });
  test("a few seconds are critical when they cover 9:30 or 16:00 ET", () => {
    const f = lateFinding(open - 5, open + 10, [A(2)]);
    expect(f?.code).toBe("chainVeryLate");
    expect(f?.msg).toContain("know the opening price");
    const close = at("2026-12-28T21:00:00Z");
    expect(lateFinding(close - 5, close + 10, [])?.msg).toContain("covers the close");
  });
  test("a wrong clock of this server is said as that", () => {
    expect(clockFinding(27_000)?.msg).toContain("27 seconds behind");
    expect(clockFinding(-8_000)?.msg).toContain("8 seconds ahead of");
    for (const x of [null, 0, 4_900]) expect(clockFinding(x)).toBeNull();
  });
});

describe.skipIf(noPg())("the job that watches the chain's time", () => {
  test("one late RPC says nothing about the chain; both late do, and it ends when the chain has caught up", async () => {
    const d = await freshDatabase();
    try {
      const ix = await testCtx(d, scenarioReader(), { chainId: 8453 });
      const real = Date.parse("2026-12-26T17:00:00Z") / 1_000;
      const node = (n: { late: number }) =>
        ({ getBlock: async () => ({ timestamp: BigInt(real - n.late) }) }) as never;
      const [a, b] = [{ late: 300 }, { late: 0 }];
      const clock = { refresh: async () => {}, seconds: () => real, offsetMs: 0 };
      const run = () => chainTimeJob({ client: node(a), client2: node(b) }, clock).run(ix);
      const open = async () =>
        (await d.sql`select code from alerts where resolved_at is null`).map((r) => r.code);
      await run();
      expect(await open()).toEqual([]);
      b.late = 200;
      await run();
      expect(await open()).toEqual(["chainVeryLate"]);
      Object.assign(a, { late: 20 });
      await run();
      expect(await open()).toEqual(["chainLate"]);
      Object.assign(a, { late: 1 });
      await run();
      expect(await open()).toEqual([]);
    } finally {
      await d.drop();
    }
  });

  test("two addresses of one stock token with the same day are told; a hub that disowns a view is too", async () => {
    const d = await freshDatabase();
    try {
      const reader = scenarioReader();
      reader.stockToken = async () => STOCK;
      const ix = await testCtx(d, reader);
      installDerived(ix);
      await ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs: scenarioLogs() });
      ix.heads = { primary: BigInt(S.lastBlock), secondary: null };
      const wrong = { text: null as string | null };
      const job = nextListingJob({ stocks: async () => wrong.text }, [], [], {
        days: [],
        open: [],
      });
      const codes = async () =>
        (
          await d.sql`select code from alerts where resolved_at is null
            and code in ('stockTwice', 'stockMismatch') order by code`
        ).map((r) => r.code);
      await job.run(ix);
      expect(await codes()).toEqual([]);
      const twin = Buffer.from("ee".repeat(20), "hex");
      for (const [table, order] of [
        ["assets", "ticker"],
        ["listings", "day_id desc"],
      ] as const) {
        await d.sql.unsafe(`create table twin as select * from ${table} order by ${order} limit 1`);
        await d.sql`update twin set token = ${twin}`;
        if (table === "assets") await d.sql`update twin set ticker = 'TWIN'`;
        else await d.sql`update twin set close_ts = null, log_index = log_index + 1000`;
        await d.sql.unsafe(`insert into ${table} select * from twin; drop table twin`);
      }
      wrong.text = "it is not the hub's view";
      await job.run(ix);
      expect(await codes()).toEqual(["stockMismatch", "stockTwice"]);
    } finally {
      await d.drop();
    }
  });
});
