import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { strikes } from "@closari/core";
import { readDataset } from "../../src/dataset.ts";
import { RULES, replay } from "../../src/reference.ts";
import {
  expectedTies,
  leastBudget,
  opens,
  PROFILES,
  tieRule,
  volBpsOf,
} from "../../src/settings.ts";

const d = readDataset(join(import.meta.dir, "../../../../replay/datasets/synthetic"));
const usd = (n: number) => BigInt(Math.round(n * 1e8));

describe("the least budget that opens a market", () => {
  test("an opening price at the floor of 2% needs ln(50) USDG", () => {
    // Twice the price is out of reach at 3% a day: P(above) is 0, raised to 0.02. ln(50) = 3.912023005.
    expect(leastBudget(usd(100), [usd(200)], 300)).toBe(3_912_024n);
  });

  test("a strike at the reference needs about ln(2) USDG", () => {
    // P(above) = cdf(-0.015) = 0.49402, a little under one half: ln(1 / 0.49402) = 0.70519.
    const least = Number(leastBudget(usd(100), [usd(100)], 300)) / 1e6;
    expect(least).toBeCloseTo(0.7052, 4);
  });

  test("a strike 1.5% up at 3% a day needs 1.19 USDG", () => {
    // d = (ln(100 / 101.5) - 0.00045) / 0.03 = -0.511296, cdf = 0.304571, ln(1 / 0.304571) = 1.18885.
    const least = Number(leastBudget(usd(100), [usd(101.5)], 300)) / 1e6;
    expect(least).toBeCloseTo(1.18885, 4);
  });

  test("opens at the least budget and not one base unit under it, nor far above", () => {
    const at = [usd(100), [usd(101.5)], 300] as const;
    const least = leastBudget(...at);
    expect(opens(...at, least)).toBe(true);
    expect(opens(...at, least - 1n)).toBe(false);
    expect(opens(...at, least * 1_000_001n)).toBe(false);
  });
});

describe("the limit for ties", () => {
  // The markets without a day void in the window to 2026-12-21: NVDA had a corporate action on one of the 30 days.
  const rule = (strikeBps: readonly number[]) =>
    tieRule(
      [["NVDA", 29] as const, ["TSLA", 30] as const, ["PLTR", 30] as const].map(([t, days]) => ({
        markets: days * strikeBps.length,
        expected: expectedTies(strikeBps, volBpsOf(t), 50),
      })),
    );

  test("the expected share, by hand", () => {
    // 0.5% to each side at 3% a day is a sixth of a standard deviation: 2 x (cdf(1/6) - 1/2) = 0.13236.
    expect(expectedTies([0], 300, 50)).toBeCloseTo(0.1324, 3);
    // The same width around a strike half a standard deviation away holds less.
    expect(expectedTies([150], 300, 50)).toBeLessThan(expectedTies([0], 300, 50));
    expect(expectedTies([-150, 150], 300, 50)).toBeCloseTo(
      (expectedTies([-150], 300, 50) + expectedTies([150], 300, 50)) / 2,
      12,
    );
  });

  test("the launch template on 89 markets: 11.1% and two times 3.3% give 18%", () => {
    const r = rule(PROFILES.launch.strikeBps);
    expect(r?.expected).toBeCloseTo(0.111, 3);
    expect(r?.standardError).toBeCloseTo(0.0333, 4);
    expect(r?.limit).toBe(0.18);
  });

  test("more markets make it stricter, and without a market there is none", () => {
    expect(tieRule([{ markets: 10_000, expected: 0.111 }])?.limit).toBe(0.12);
    expect(tieRule([{ markets: 0, expected: 0.111 }])).toBeNull();
  });

  test("the rule would be looser than the 10% of the nine markets and the 8% of production, so these stay", () => {
    expect(rule(PROFILES.nine.strikeBps)?.limit).toBeGreaterThan(0.1);
    expect([PROFILES.nine.aboveTieLimit, PROFILES.production.aboveTieLimit]).toEqual([0.1, 0.08]);
  });
});

describe("the profiles", () => {
  test("production is the template of the contracts, launch one market for each of six stocks at 2 USDC", () => {
    expect(PROFILES.production.strikeBps).toBe(strikes.LAUNCH_STRIKE_BPS);
    expect(PROFILES.production.budget).toBe(2_000_000_000n);
    expect(PROFILES.production.stocks).toBeUndefined();
    const launch = {
      strikeBps: [0],
      edgeBps: [],
      budget: 2_000_000n,
      stocks: ["NVDA", "TSLA", "AMZN", "GOOGL", "INTC", "MSTR"],
      baseFeeBps: 25,
      maxBudgetBps: 500,
      maxReservedBps: 2_000,
      aboveTieLimit: null,
      gas: 0.02,
      pool: 100,
    };
    expect(PROFILES.launch).toEqual(launch);
    // The larger one for later: three markets a stock at 140 USDG.
    const near = { strikeBps: [-150, 150], edgeBps: [-150, 150] };
    expect(PROFILES.nine).toEqual({
      ...launch,
      ...near,
      budget: 140_000_000n,
      stocks: ["NVDA", "TSLA", "PLTR"],
      maxReservedBps: 5_000,
      aboveTieLimit: 0.1,
      gas: 0.5,
      pool: 5_000,
    });
    expect([volBpsOf("NVDA"), volBpsOf("PLTR"), volBpsOf("SYNA")]).toEqual([300, 410, 300]);
  });

  test("the launch profile lists one market at the listing's price, and no range", () => {
    const [full, small] = [replay(d), replay(d, RULES, PROFILES.launch)];
    expect(small).toHaveLength(35);
    for (const [i, r] of small.entries()) {
      const all = full[i];
      if ("refused" in r || !all || "refused" in all) {
        expect<unknown>(r).toEqual(all);
        continue;
      }
      expect([r.reference, r.close, r.range]).toEqual([all.reference, all.close, null]);
      // The price of the listing, rounded to the tick of 0.50.
      const strike = Math.round(Number(r.reference.price8) / 5e7) * 5e7;
      expect(r.above.map((m) => m.strike8)).toEqual([String(strike)]);
    }
    // By hand, SYNA on 2026-11-17: listed at 100 and closed at 100.60, over the tie band of 0.5%.
    expect(small[0]).toMatchObject({ above: [{ strike8: "10000000000", outcome: 1 }] });
  });

  test("the nine-market profile lists the two near strikes and the range of the same days", () => {
    const [full, small] = [replay(d), replay(d, RULES, PROFILES.nine)];
    expect(small).toHaveLength(35);
    for (const [i, r] of small.entries()) {
      const all = full[i];
      if ("refused" in r || !all || "refused" in all) {
        expect<unknown>(r).toEqual(all);
        continue;
      }
      expect(r.close).toEqual(all.close);
      expect(r.above).toEqual(all.above.slice(2, 4));
      expect(r.range).toEqual(all.range);
    }
  });

  test("a budget too small for one market skips it, and for all of them refuses the day", () => {
    const at = (budget: bigint) => {
      const r = replay(d, RULES, { ...PROFILES.nine, budget }).find((x) => x.ticker === "SYNA");
      return r && "refused" in r ? r.refused : r && [...r.above, r.range].map((m) => m?.outcome);
    };
    // SYNA on 2026-11-17: reference 100, strikes 98.5 and 101.5. The range has the lowest opening price, then the upper
    // strike, then the lower one.
    const least = [[98.5], [101.5], [98.5, 101.5]].map((es) =>
      leastBudget(usd(100), es.map(usd), 300),
    ) as [bigint, bigint, bigint];
    expect(least[0] < least[1] && least[1] <= least[2]).toBe(true);
    expect(at(least[2])).toEqual([1, 0, 1]);
    expect(at(least[1] - 1n)).toEqual([1, "SKIP_2", "SKIP_2"]);
    expect(at(least[0] - 1n)).toBe("NoMarketsOpened");
  });

  test("without a range, a budget too small for the only market refuses the day", () => {
    const at = (budget: bigint) =>
      replay(d, RULES, { ...PROFILES.launch, budget }).find((x) => x.ticker === "SYNA");
    const least = leastBudget(usd(100), [usd(100)], 300);
    expect(at(least)).toMatchObject({ above: [{ outcome: 1 }], range: null });
    expect(at(least - 1n)).toMatchObject({ refused: "NoMarketsOpened" });
  });
});
