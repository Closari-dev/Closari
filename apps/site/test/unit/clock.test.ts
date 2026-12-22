import { describe, expect, test } from "bun:test";
import { settlement } from "@closari/core";
import {
  clockLine,
  clockPoints,
  dayProgress,
  RESULT_DELAY,
  tradingEnded,
} from "../../src/live/clock.ts";

describe("the market's clock", () => {
  // Wed 2026-11-25: listed Tue 16:12 ET, trading ends 09:30 ET, close 16:00 ET.
  const m = {
    state: "TRADING" as const,
    createdTs: 1_795_554_720,
    haltTs: 1_795_617_000,
    closeTs: 1_795_640_400,
  };
  const athens = "Europe/Athens";
  test("before the end: when, in the reader's time too, and in how long", () => {
    expect(clockLine(m, m.haltTs - 9_000, athens)).toBe(
      "Trading ends at 09:30 ET (16:30 your time), in 2 h 30 min.",
    );
    expect(clockLine(m, m.haltTs - 3 * 86_400 - 7_200, "America/New_York")).toBe(
      "Trading ends on Wed at 09:30 ET, in 3 d 2 h.",
    );
    expect(clockLine(m, null, athens)).toBe("Trading ends at 09:30 ET (16:30 your time).");
  });
  test("for the hours between: trading has ended, and when the result comes", () => {
    const text =
      "Trading has ended. The result comes after the close, about 16:05 ET (23:05 your time).";
    expect(clockLine(m, m.haltTs, athens)).toBe(text);
    expect(clockLine(m, m.closeTs + 300, athens)).toBe(text);
    expect(clockLine(m, m.closeTs + 301, athens)).toBe("Trading has ended. The result is due now.");
    expect(tradingEnded(m, m.haltTs - 1)).toBe(false);
    expect(tradingEnded(m, null)).toBe(false);
  });
  test("a final market has no clock", () => {
    const over = { ...m, state: "RESOLVED" as const };
    expect(clockLine(over, m.closeTs + 900)).toBeNull();
    expect(tradingEnded(over, m.closeTs + 900)).toBe(false);
  });
  test("an early-close day ends trading at the same time and has its result at 13:05", () => {
    const early = { ...m, closeTs: 1_795_629_600 };
    expect(clockLine(early, m.haltTs, athens)).toContain("about 13:05 ET (20:05 your time)");
  });
  test("the three moments, with the wait of the contract", () => {
    expect(RESULT_DELAY).toBe(settlement.SETTLE_DELAY);
    expect(clockPoints(m, "Asia/Tokyo")).toEqual([
      { label: "Listed", time: "Tue 16:12", local: "Wed 06:12" },
      { label: "Trading ends", time: "Wed 09:30", local: "23:30" },
      { label: "Result", time: "Wed 16:05", local: "Thu 06:05" },
    ]);
  });
  test("the day's progress: half to the end of trading, half to the result", () => {
    const m = { createdTs: 0, haltTs: 1_000, closeTs: 1_700 }; // result at 2,000
    const at = (ts: number | null) => dayProgress(ts, m);
    expect([null, -5, 0, 500, 1_000, 1_500, 2_000, 9_000].map(at)).toEqual([
      0, 0, 0, 0.25, 0.5, 0.75, 1, 1,
    ]);
  });
});
