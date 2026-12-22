import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { strikes } from "@closari/core";
import { readDataset } from "../../src/dataset.ts";
import { RULES, replay } from "../../src/reference.ts";
import { leastBudget, opens, PROFILES, volBpsOf } from "../../src/settings.ts";

const d = readDataset(join(import.meta.dir, "../../../../replay/datasets/synthetic"));
const usd = (n: number) => BigInt(Math.round(n * 1e8));

describe("the least budget that opens a market", () => {
  test("an opening price at the floor of 2% needs ln(50) x 100 USDG", () => {
    // Twice the price is out of reach at 3% a day: P(above) is 0, raised to 0.02. ln(50) = 3.912023005.
    expect(leastBudget(usd(100), [usd(200)], 300)).toBe(391_202_301n);
  });

  test("a strike at the reference needs about ln(2) x 100 USDG", () => {
    // P(above) = cdf(-0.015) = 0.49402, a little under one half: ln(1 / 0.49402) = 0.70519.
    const least = Number(leastBudget(usd(100), [usd(100)], 300)) / 1e6;
    expect(least).toBeCloseTo(70.52, 2);
  });

  test("a strike 1.5% up at 3% a day needs 118.89 USDG", () => {
    // d = (ln(100 / 101.5) - 0.00045) / 0.03 = -0.511296, cdf = 0.304571, ln(1 / 0.304571) = 1.18885.
    const least = Number(leastBudget(usd(100), [usd(101.5)], 300)) / 1e6;
    expect(least).toBeCloseTo(118.885, 2);
  });

  test("opens at the least budget and not one base unit under it, nor far above", () => {
    const at = [usd(100), [usd(101.5)], 300] as const;
    const least = leastBudget(...at);
    expect(opens(...at, least)).toBe(true);
    expect(opens(...at, least - 1n)).toBe(false);
    expect(opens(...at, least * 10_001n)).toBe(false);
  });
});

describe("the profiles", () => {
  test("production is the template of the contracts, launch the small one at 140 USDG", () => {
    expect(PROFILES.production.strikeBps).toBe(strikes.LAUNCH_STRIKE_BPS);
    expect(PROFILES.production.budget).toBe(2_000_000_000n);
    expect(PROFILES.production.stocks).toBeUndefined();
    expect(PROFILES.launch).toEqual({
      strikeBps: [-150, 150],
      edgeBps: [-150, 150],
      budget: 140_000_000n,
      stocks: ["NVDA", "TSLA", "PLTR"],
      baseFeeBps: 25,
      maxBudgetBps: 500,
      maxReservedBps: 5_000,
      aboveTieLimit: 0.1,
    });
    expect([volBpsOf("NVDA"), volBpsOf("PLTR"), volBpsOf("SYNA")]).toEqual([300, 410, 300]);
  });

  test("the launch profile lists the two near strikes and the range of the same days", () => {
    const [full, small] = [replay(d), replay(d, RULES, PROFILES.launch)];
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
      const r = replay(d, RULES, { ...PROFILES.launch, budget }).find((x) => x.ticker === "SYNA");
      return r && "refused" in r ? r.refused : r && [...r.above, r.range].map((m) => m.outcome);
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
});
