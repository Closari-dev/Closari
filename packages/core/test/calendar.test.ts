import { describe, expect, test } from "bun:test";
import {
  dayIdOf,
  etToUtcSeconds,
  feedsReopenAt,
  haltTs,
  isoOf,
  LISTING_ENDS_BEFORE_OPEN,
  rampStartTs,
  sessionFor,
  sessionsBetween,
} from "../src/calendar/nyse.ts";

describe("NYSE calendar", () => {
  test("DST edge 2026-11-01: EDT Friday vs EST Monday", () => {
    expect(() => sessionFor("2026-10-30")).toThrow(); // before COVERED_FROM
    expect(sessionFor("2026-11-02")).toEqual({
      dayId: 20759,
      iso: "2026-11-02",
      openTs: 1793629800,
      closeTs: 1793653200,
      early: false,
    });
  });

  test("DST edge 2027-03-14: EST Friday vs EDT Monday", () => {
    expect(sessionFor("2027-03-12")).toMatchObject({
      dayId: 20889,
      openTs: 1804861800,
      closeTs: 1804885200,
    });
    expect(sessionFor("2027-03-15")).toMatchObject({
      dayId: 20892,
      openTs: 1805117400,
      closeTs: 1805140800,
    });
  });

  test("early closes at 13:00 ET", () => {
    expect(sessionFor("2026-11-27")).toMatchObject({
      dayId: 20784,
      openTs: 1795789800,
      closeTs: 1795802400,
      early: true,
    });
    expect(sessionFor("2026-12-24")).toMatchObject({
      dayId: 20811,
      openTs: 1798122600,
      closeTs: 1798135200,
      early: true,
    });
  });

  test("holidays and weekends are closed", () => {
    expect(sessionFor("2026-11-26")).toBeNull();
    expect(sessionFor("2026-12-25")).toBeNull();
    expect(sessionFor("2026-11-21")).toBeNull();
    expect(sessionFor("2026-11-22")).toBeNull();
  });

  test("halt and fee-ramp start", () => {
    const s = sessionFor("2026-11-23");
    expect(s).not.toBeNull();
    if (!s) return;
    expect(s.openTs).toBe(1795444200);
    expect(haltTs(s)).toBe(1795444200); // trading ends at the open
    expect(rampStartTs(s)).toBe(1795444200 - 1800);
  });

  test("listing ends an hour before the open, so a market has its whole fee ramp and void average", () => {
    expect(LISTING_ENDS_BEFORE_OPEN).toBe(3_600);
  });

  test("the feeds rest from 20:00 ET of the last session's day until 20:00 ET of the evening before the next one", () => {
    const at = (now: [string, number, number], day: string) => {
      const reopens = feedsReopenAt(etToUtcSeconds(...now), dayIdOf(day));
      return reopens === null ? null : new Date(reopens * 1_000).toISOString();
    };
    // The launch: Thursday 24 is an early close, Friday 25 a holiday, then the weekend. 20:00 ET is 01:00 UTC.
    expect(at(["2026-12-24", 19, 59], "2026-12-28")).toBeNull();
    expect(at(["2026-12-24", 20, 0], "2026-12-28")).toBe("2026-12-28T01:00:00.000Z");
    expect(at(["2026-12-25", 12, 0], "2026-12-28")).toBe("2026-12-28T01:00:00.000Z");
    expect(at(["2026-12-27", 19, 59], "2026-12-28")).toBe("2026-12-28T01:00:00.000Z");
    expect(at(["2026-12-27", 20, 0], "2026-12-28")).toBeNull();
    // A usual weekend, and a holiday in the middle of a week.
    expect(at(["2026-12-05", 9, 0], "2026-12-07")).toBe("2026-12-07T01:00:00.000Z");
    expect(at(["2026-11-25", 21, 0], "2026-11-27")).toBe("2026-11-27T01:00:00.000Z");
    // Between two sessions in a row they never rest: an old reference is a fault then.
    expect(at(["2026-12-21", 16, 0], "2026-12-22")).toBeNull();
    expect(at(["2026-12-21", 23, 59], "2026-12-22")).toBeNull();
    // Not a trading day, or beyond the tables: nothing is known, so nothing is excused.
    expect(at(["2026-12-26", 9, 0], "2026-12-25")).toBeNull();
    expect(feedsReopenAt(etToUtcSeconds("2026-12-26", 9, 0), dayIdOf("2028-01-03"))).toBeNull();
    expect(feedsReopenAt(0, dayIdOf("2026-11-02"))).toBeNull();
  });

  test("day ids round-trip and ranges are bounded", () => {
    expect(dayIdOf("2026-11-23")).toBe(20780);
    expect(isoOf(20780)).toBe("2026-11-23");
    expect(() => sessionFor("2028-01-03")).toThrow();
    const nov = sessionsBetween("2026-11-01", "2026-11-30");
    expect(nov.length).toBe(20); // 21 weekdays minus Thanksgiving
  });
});
