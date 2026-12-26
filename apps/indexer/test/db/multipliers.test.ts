// A stock token's multiplier or pause that changes, the days that are left out, and the guardian's skip.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { calendar, type leftOut, type steps } from "@closari/core";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import { STOCK_EVENTS } from "@closari/service";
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
import { stockTouchesJob, touchText } from "../../src/monitor/stock-touches.ts";
import {
  A,
  CONTRACTS,
  fakeLog,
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

describe.skipIf(noPg())("a change between a day's listing and its settlement", () => {
  const REG = A(0x4e6);
  const event = (
    name: string,
    args: Record<string, unknown>,
    address: Address,
    block: number,
    logIndex = 0,
  ) => fakeLog(STOCK_EVENTS as never, name, args, { address, block, logIndex });
  const pause = (paused: boolean, block: number, token = STOCK, at = REG) =>
    event("OraclePausedSet", { token, paused }, at, block);

  /** The scenario's day, listed and settled as its events say; `open`: its markets have no result yet. */
  const setup = async (o: { open: boolean }) => {
    const d = await freshDatabase();
    const reader = scenarioReader();
    reader.stockToken = async () => STOCK;
    const c = await testCtx(d, reader);
    installDerived(c);
    await ingestPage(c, { from: 1n, to: BigInt(S.lastBlock), logs: scenarioLogs() });
    if (o.open) await d.sql`update markets set state = 0, final_block = null`;
    const [m] =
      await d.sql`select min(block)::int as listed, max(final_block)::int as final from markets`;
    const logs: Log[] = [];
    const asked: [string[], number, number][] = [];
    const chain = {
      head: S.lastBlock,
      time: S.open - 3_600,
      fails: false,
      heads: async () => ({ primary: BigInt(chain.head), secondary: null, secondaryDown: false }),
      registryOf: async () => REG,
      stockLogs: async (address: Address[], from: number, to: number) => {
        if (chain.fails) throw new Error("no answer");
        asked.push([address, from, to]);
        return logs.filter(
          (l) =>
            address.some((a) => a.toLowerCase() === l.address.toLowerCase()) &&
            Number(l.blockNumber) >= from &&
            Number(l.blockNumber) <= to,
        );
      },
    };
    c.reader.block = async () => ({ hash: `0x${"0".repeat(64)}`, timestamp: chain.time });
    const job = stockTouchesJob(chain);
    const told = async () =>
      (
        await d.sql`select msg from alerts where code = 'stockTouched' and resolved_at is null order by detail->>'block', key`
      ).map((r) => r.msg as string);
    return {
      d,
      c,
      chain,
      logs,
      asked,
      told,
      run: () => job.run(c),
      listed: Number(m?.listed),
      final: Number(m?.final),
    };
  };

  test("a pause that was undone is told all the same, twice, and the guardian's way out with it", async () => {
    const x = await setup({ open: true });
    try {
      x.logs.push(
        pause(true, x.listed + 1),
        pause(false, x.listed + 2),
        // Another stock's pause, one before the listing, and one that another contract claims.
        pause(true, x.listed + 1, A(0x77)),
        pause(true, x.listed - 1),
        pause(true, x.listed + 1, STOCK, A(0x78)),
      );
      await x.run();
      const [one, two, ...more] = await x.told();
      expect(more).toEqual([]);
      expect(one).toContain("its price was paused. If this is undone");
      expect(one).toContain("void the day's markets until 2026-11-25T14:30:00.000Z (9:30 ET)");
      expect(two).toContain("the pause of its price ended");
      expect(x.asked).toEqual([[[STOCK, REG], x.listed, S.lastBlock]]);
      // Nothing is asked twice; new blocks are.
      await x.run();
      expect(x.asked).toHaveLength(1);
      x.chain.head += 5;
      x.chain.time = S.open;
      await x.run();
      expect(x.asked[1]?.slice(1)).toEqual([S.lastBlock + 1, S.lastBlock + 5]);
      // Another process knows them too, and a read that fails ends nothing.
      x.chain.head += 5;
      x.chain.fails = true;
      await expect(stockTouchesJob(x.chain).run(x.c)).rejects.toThrow("no answer");
      expect(await x.told()).toHaveLength(2);
      x.chain.fails = false;
      await stockTouchesJob(x.chain).run(x.c);
      expect(await x.told()).toHaveLength(2);
    } finally {
      await x.d.drop();
    }
  });

  test("a change just before the settlement is found after it too, and none after it; the alert ends a day later", async () => {
    const x = await setup({ open: false });
    try {
      expect(x.final).toBeGreaterThan(x.listed);
      x.chain.time = S.close + 600;
      const dividend = (block: number, from: bigint, to: bigint) => [
        event("MultiplierUpdated", { newMultiplier: to }, STOCK, block, 1),
        event(
          "UIMultiplierUpdated",
          { oldMultiplier: from, newMultiplier: to, at: BigInt(S.close) },
          STOCK,
          block,
          2,
        ),
      ];
      x.logs.push(...dividend(x.final - 1, E18, 2n * E18), ...dividend(x.final + 1, 2n * E18, E18));
      await x.run();
      const told = await x.told();
      expect(told).toHaveLength(1);
      expect(told[0]).toContain("its multiplier was set from 1 to 2. The day is settled");
      x.chain.time = S.close + 86_400;
      await x.run();
      expect(await x.told()).toEqual([]);
    } finally {
      await x.d.drop();
    }
  });

  test("a long standstill is searched page by page, with no more addresses in a request than the RPC takes", async () => {
    const x = await setup({ open: true });
    try {
      Object.assign(x.c.cfg, { logSpanMax: 10n, logAddressesMax: 1 });
      x.logs.push(pause(true, S.lastBlock));
      await x.run();
      expect(await x.told()).toHaveLength(1);
      expect(Math.max(...x.asked.map(([a]) => a.length))).toBe(1);
      expect(Math.max(...x.asked.map(([, from, to]) => to - from))).toBe(9);
    } finally {
      await x.d.drop();
    }
  });
});

test("one transaction in words: a multiplier told once, and a change that is only announced", () => {
  const log = (name: string, args: Record<string, unknown>) =>
    fakeLog(STOCK_EVENTS as never, name, args, { address: STOCK, block: 1, logIndex: 0 });
  expect(touchText([log("MultiplierUpdated", { newMultiplier: 2n * E18 })], 0)).toBe(
    "its multiplier was set to 2",
  );
  expect(
    touchText(
      [
        log("UIMultiplierUpdated", {
          oldMultiplier: E18,
          newMultiplier: 8n * E18,
          at: BigInt(S.open),
        }),
      ],
      S.open - 60,
    ),
  ).toBe("its multiplier was set from 1 to 8, to apply from 2026-11-25T14:30:00.000Z");
});
