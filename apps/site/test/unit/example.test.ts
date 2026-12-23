// The figures of the worked example (100 NVDA Yes at 0.62) and of a market's depth, computed from the shared maths at the
// launch size and fee, and compared with what the README, the pages and the paper desk say.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { lmsr, poolCopy } from "@closari/core";
import assets from "../../../../contracts/config/assets.4663.json" with { type: "json" };
import manifest from "../../../../infra/launch/manifest.example.json" with { type: "json" };
import {
  baseFeeBps,
  contract,
  marketBudget,
  openingPrices,
  quote,
  strikeLevels,
  universe,
} from "../../src/markets.js";

const { Dec } = lmsr;
const ROOT = join(import.meta.dir, "..", "..", "..", "..");
const file = (path: string) => readFileSync(join(ROOT, path), "utf8").replace(/\s+/g, " ");
const README = file("README.md");
const EDITORIAL = file("apps/site/src/Editorial.jsx");
const STORIES = file("apps/site/src/stories.js");

const BUDGET = BigInt(manifest.canary.budgetAbove);
const FEE = manifest.fees.launchPeriod.baseFeeBps;
const RAMP = manifest.fees.rampMaxBps;
const VOLS: Record<string, number> = assets.volBps;
const cents = (x: number) => Math.round(x * 1e8);
const usd8 = (x: number) => BigInt(cents(x));

/** The contract's market: opening prices, b, and the price moved to `now` by earlier trades (null: as it opened). */
function market(ref8: bigint, edges8: bigint[], vol: number, budget: bigint, now: number[] | null) {
  const opening = lmsr.rawPrior(ref8, edges8, vol).map((p) => Dec.max(p, "0.02"));
  const b = new Dec(budget.toString()).div(Dec.ln(new Dec(1).div(Dec.min(...opening))));
  const bWad = BigInt(b.mul("1e12").floor().toFixed(0));
  const p = now?.map((x) => new Dec(x)) ?? opening;
  const least = Dec.min(...p);
  const x = p.map((q) => BigInt(new Dec(bWad.toString()).mul(Dec.ln(q.div(least))).toFixed(0)));
  return {
    b: b.toNumber() / 1e6,
    opening: opening.map((q) => q.toNumber()),
    buy(outcome: number, shares: number) {
      const cost = lmsr.buyExact(x, bWad, outcome, BigInt(shares) * 1_000_000n).ceil();
      const fee = (bps: number) => cost.mul(bps).div(10_000).ceil().toNumber() / 1e6;
      const weight = p.map((q, i) =>
        q.mul(Dec.exp(new Dec(i === outcome ? shares * 1e6 : 0).div(b))).toNumber(),
      );
      const after = (weight[outcome] as number) / weight.reduce((s, w) => s + w, 0);
      return { cost: cost.toNumber() / 1e6, fee, after };
    },
  };
}
const MOVED = [0.38, 0.62];
const nvda = market(usd8(187.19), [usd8(190)], VOLS.NVDA as number, BUDGET, MOVED);
const buy = nvda.buy(1, 100);
const two = (x: number) => x.toFixed(2);

describe("the worked example", () => {
  test("the second audit's figures come out of the same maths: its strike lies 1.5% under the price at listing", () => {
    const at = (budget: bigint) =>
      two(market(10n ** 12n, [985n * 10n ** 9n], 300, budget, MOVED).buy(1, 100).cost);
    expect([at(140_000_000n), at(250_000_000n)]).toEqual(["70.95", "67.24"]);
  });

  test("the README, the case study and the strike note show what the contract charges", () => {
    const total = buy.cost + buy.fee(FEE);
    const [cost, fee, sum] = [two(buy.cost), two(buy.fee(FEE)), two(total)];
    const after = `${(buy.after * 100).toFixed(1)}¢`;
    expect(README).toContain(`buying 100 YES costs ${cost} USDG plus the 0.25% launch fee`);
    expect(README).toContain(`(${sum} USDG in total) and moves YES to about ${two(buy.after)}`);
    expect(README).toContain(`pays up to ${two(buy.fee(FEE + RAMP))} USDG in fees`);
    expect(STORIES).toContain(`A ${sum} USDG ticket`);
    expect(STORIES).toContain(`a 100-share buy costs ${cost} USDG before fees`);
    expect(STORIES).toContain(`fee adds ${fee} USDG`);
    expect(STORIES).toContain(`the next Yes quote at about ${after}`);
    expect(STORIES).toContain(`leaves a gain of ${two(100 - total)} USDG`);
    expect(STORIES).toContain(`loses the ${sum} USDG paid`);
    expect(STORIES).toContain(`The ${fee} USDG fee comes back`);
    expect(EDITORIAL).toContain(`costs about ${cost} USDG before fees`);
    expect(EDITORIAL).toContain(`the total rounds to ${sum} USDG`);
    expect(EDITORIAL).toContain(`quotes Yes at about ${after}`);
    expect(EDITORIAL).toContain(`would add up to ${two(buy.fee(RAMP))} USDG`);
    expect(FEE).toBe(25);
  });

  test("the depth: b from the budget and the lowest opening price", () => {
    const [b, opens] = [Math.round(nvda.b), nvda.opening[1] as number];
    expect(README).toContain(`opens YES at about ${two(opens)}, so it has b ≈ ${b} shares`);
    expect(EDITORIAL).toContain(`opened Yes at about ${Math.round(opens * 100)}¢`);
    expect(EDITORIAL).toContain(`liquidity parameter of about ${b} shares`);
    const budget = `${BUDGET / 1_000_000n} USDG`;
    expect(README).toContain(`can lose at most ${budget}`);
    expect(EDITORIAL).toContain(`the launch budget of ${budget}`);
    expect(STORIES).toContain(`A launch budget of ${budget}`);
    for (const text of [README, EDITORIAL, STORIES])
      expect(text).not.toMatch(/2,000 USDG|2,885|62\.41|62\.72|ln\(n\)/);
  });

  test("the range note", () => {
    const tsla = market(usd8(400), [usd8(394), usd8(406)], VOLS.TSLA as number, BUDGET, null);
    const [low, mid, high] = tsla.opening.map((p) => `${Math.round(p * 100)}¢`);
    expect(EDITORIAL).toContain(`They start at about ${low}, ${mid} and ${high}.`);
    expect(EDITORIAL).toContain(`bucket cost about ${two(tsla.buy(1, 50).cost)} USDG before fees`);
  });
});

describe("the paper desk prices like the contract", () => {
  test("the launch size, fee and volatilities", () => {
    expect(BigInt(marketBudget) * 1_000_000n).toBe(BUDGET);
    expect(manifest.canary.budgetRange).toBe(manifest.canary.budgetAbove);
    expect(baseFeeBps).toBe(FEE);
    for (const a of universe)
      expect([a.ticker, a.volBps]).toEqual([a.ticker, VOLS[a.ticker as string]]);
  });

  test("the example, to a hundredth of a cent", () => {
    const m = contract(universe[0], "Strike");
    const q = quote(m, [], 0, 100, "Buy");
    expect(m.b).toBeCloseTo(nvda.b, 3);
    expect(q?.value).toBeCloseTo(buy.cost, 4);
    expect(q?.total).toBeCloseTo(buy.cost + buy.fee(FEE), 4);
    expect(q?.priceAfter).toBeCloseTo(buy.after, 5);
  });

  test("the depth of every market of every stock", () => {
    for (const a of universe)
      for (const level of [...strikeLevels, "daily"] as const) {
        const m = contract(a, level === "daily" ? "Range" : "Strike", level as string);
        const edges = (level === "daily" ? (m.boundaries as number[]) : [m.strike as number]).map(
          usd8,
        );
        const exact = market(usd8(m.reference as number), edges, a.volBps as number, BUDGET, null);
        expect(Math.abs(m.b / exact.b - 1)).toBeLessThan(1e-5);
        if (level === "daily")
          for (const [i, p] of m.probabilities.entries())
            expect(p).toBeCloseTo(exact.opening[i] as number, 5);
      }
  });

  test("no outcome opens under 2%, and the prices sum to one", () => {
    const p = openingPrices(100, [90], 100);
    expect(p[0]).toBe(0.02);
    expect(p.reduce((s: number, x: number) => s + x, 0)).toBeCloseTo(1, 12);
  });
});

describe("what the team can change", () => {
  test("the settlement guide and the pool page say it in the same words, and the README says the same things", () => {
    expect(EDITORIAL).toContain(poolCopy.POWERS);
    expect(file("apps/site/src/app/PoolPanels.tsx")).toContain("{poolCopy.POWERS}");
    for (const fact of [
      "no role can move anybody's funds or stop a claim",
      "The owner multisig chooses what future markets settle on.",
      "A day that is listed already keeps its feed.",
      "The owner multisig can propose another delay, a shorter one or none. That proposal waits for the delay in force",
    ])
      expect(README).toContain(fact);
    for (const path of ["README.md", "docs/keep-access-to-your-funds.md"])
      expect([path, file(path)]).toEqual([path, expect.not.stringMatching(/admin path/i)]);
  });
});
