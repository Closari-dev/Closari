import { describe, expect, test } from "bun:test";
import { KILL_CRITERIA } from "../src/index.ts";

// The numbers are fixed in writing (Backend §12, M8 spec §10.3). They are repeated here on purpose: a change to the
// table must be a decision, not an edit.
describe("kill criteria (D43)", () => {
  test("three thresholds: metric, days after launch, minimum", () => {
    expect(KILL_CRITERIA.thresholds).toEqual([
      { metric: "uniqueWallets", offsetDays: 14, threshold: 250 },
      { metric: "cumulativeVolume", offsetDays: 30, threshold: "500000000000" }, // 500,000 USDG
      { metric: "activeMarkets7dAvg", offsetDays: 60, threshold: 15 },
    ]);
  });

  test("a market is active in a day from 10 trades or 1,000 USDG of volume", () => {
    expect(KILL_CRITERIA.activeMarket).toEqual({ minTrades: 10, minGross: "1000000000" });
  });

  test("two safety stops: day voids above 10% on 3 days running, void loss above 25% of budgets over 5 days", () => {
    expect(KILL_CRITERIA.safetyStops).toEqual({
      dayVoids: { abovePct: 10, days: 3 },
      voidLoss: { abovePct: 25, days: 5 },
    });
  });
});
