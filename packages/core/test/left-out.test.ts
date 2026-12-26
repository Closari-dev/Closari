import { describe, expect, test } from "bun:test";
import { calendar, chain, leftOut as L } from "../src/index.ts";

const id = calendar.dayIdOf;
const DAYS = L.leftOutDaysOf(chain.BASE.id);
const OPEN = L.openQuestionsOf(chain.BASE.id);
const NVDA = chain.LAUNCH_STOCKS[0] as chain.LaunchStock;

describe("the list", () => {
  test("each day is a session, once, with the company's announcement and the date of the look-up", () => {
    const keys = DAYS.map((d) => `${d.ticker}:${d.day}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const d of [...DAYS, ...OPEN]) {
      expect(chain.LAUNCH_STOCKS.map((s) => s.ticker)).toContain(d.ticker);
      expect(d.source).toStartWith("https://");
      expect(calendar.isoOf(id(d.lookedUp))).toBe(d.lookedUp);
    }
    // The calendar of sessions begins in November 2026; before it, no weekend is all that can be asked.
    for (const { day } of DAYS)
      if (day >= calendar.COVERED_FROM) expect(calendar.sessionFor(day)).not.toBeNull();
      else expect([0, 6]).not.toContain(new Date(`${day}T00:00:00Z`).getUTCDay());
  });
  test("a split has its eve on the list, on the session before", () => {
    for (const s of DAYS.filter((d) => d.reason === "split")) {
      let eve = id(s.day) - 1;
      while (!calendar.sessionFor(calendar.isoOf(eve))) eve--;
      expect(L.leftOut(s.ticker, eve)?.reason).toBe("eve of a split");
    }
  });
  test("NVIDIA's payment days, and not its ex-day; nothing for a stock that pays none", () => {
    expect(DAYS.filter((d) => d.ticker === "NVDA").map((d) => d.day)).toEqual([
      "2026-10-01",
      "2026-12-23",
    ]);
    expect(L.leftOut("NVDA", id("2026-12-02"))).toBeNull();
    for (const t of ["TSLA", "PLTR"]) expect(L.nextLeftOut(t, 0)).toBeNull();
  });
  test("only the launch's stocks are on it, and each of them that has paid a dividend has a next day or a question", () => {
    const launched = chain.LAUNCH_STOCKS.map((s) => s.ticker);
    for (const x of [...DAYS, ...OPEN]) expect(launched).toContain(x.ticker);
    for (const t of new Set(
      DAYS.filter((d) => d.reason === "dividend payment").map((d) => d.ticker),
    )) {
      const last = DAYS.filter((d) => d.ticker === t && d.reason === "dividend payment")
        .map((d) => d.day)
        .sort()
        .at(-1) as string;
      const q = OPEN.filter((x) => x.ticker === t && x.reason === "dividend payment");
      expect([t, q.length]).toEqual([t, 1]);
      expect(q[0]?.since).toBe(calendar.isoOf(id(last) + 1));
    }
  });
  test("a stock that is not launched is in no answer, whatever this file knows of its company", () => {
    for (const t of ["PLTR", "AAPL", "META", "MSFT", "SNDK", "CRCL"])
      if (!chain.LAUNCH_STOCKS.some((s) => s.ticker === t)) {
        expect([t, L.nextLeftOut(t, 0)]).toEqual([t, null]);
        expect(L.openQuestions(id("2027-06-01")).map((q) => q.ticker)).not.toContain(t);
      }
  });
  test("other chains have no list", () => {
    for (const c of [4663, 46630, 31337])
      expect([L.leftOutDaysOf(c), L.openQuestionsOf(c)]).toEqual([[], []]);
  });
});

describe("the questions", () => {
  test("a day by the ticker, by Coinbase's token and by the reader contract", () => {
    const view = `0x${"ab".repeat(20)}` as const;
    const stocks = [{ ...NVDA, view }];
    const day = id("2026-12-23");
    for (const s of ["NVDA", NVDA.token, NVDA.token.toLowerCase(), view])
      expect(L.leftOut(s, day, { stocks })?.reason).toBe("dividend payment");
    expect(L.leftOut(NVDA.token, day + 1)).toBeNull();
    expect(L.leftOut(chain.LAUNCH_STOCKS[1]?.token ?? "", day)).toBeNull();
    expect(L.leftOut(`0x${"12".repeat(20)}`, day)).toBeNull();
  });
  test("the next day on the list, today included", () => {
    expect(L.nextLeftOut("NVDA", id("2026-10-02"))?.day).toBe("2026-12-23");
    expect(L.nextLeftOut("NVDA", id("2026-12-23"))?.day).toBe("2026-12-23");
    expect(L.nextLeftOut("NVDA", id("2026-12-24"))).toBeNull();
  });
  test("NVIDIA's next payment day is an open question until the list has it", () => {
    const since = id("2026-12-24");
    const nvidia = (from: number, o: L.LeftOutLists = {}) =>
      L.openQuestions(from, o).filter((q) => q.ticker === "NVDA");
    expect(nvidia(since - 1)).toEqual([]);
    expect(nvidia(since).map((q) => q.reason)).toEqual(["dividend payment"]);
    const known: L.LeftOutDay = {
      ticker: "NVDA",
      day: "2027-04-01",
      reason: "dividend payment",
      source: "https://company.invalid/made-up-for-this-test",
      lookedUp: "2027-02-25",
    };
    expect(nvidia(since, { days: [...DAYS, known] })).toEqual([]);
    // A split does not answer when the dividend is paid.
    expect(nvidia(since, { days: [...DAYS, { ...known, reason: "split" }] })).toHaveLength(1);
  });
});
