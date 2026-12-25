// The figures of the worked example (2 NVDA Yes in a launch market) and of a market's depth, computed from the shared maths at the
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
  launch,
  launchMarket,
  marketBudget,
  openingPrices,
  paperTemplate,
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

const SMALL = BigInt(launch.budget) * 1_000_000n;
const PAPER = BigInt(marketBudget) * 1_000_000n;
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
      const cost = lmsr.buyExact(x, bWad, outcome, BigInt(Math.round(shares * 1e6))).ceil();
      const fee = (bps: number) => cost.mul(bps).div(10_000).ceil().toNumber() / 1e6;
      const weight = p.map((q, i) =>
        q.mul(Dec.exp(new Dec(i === outcome ? shares * 1e6 : 0).div(b))).toNumber(),
      );
      const after = (weight[outcome] as number) / weight.reduce((s, w) => s + w, 0);
      return { cost: cost.toNumber() / 1e6, fee, after };
    },
  };
}
const LAUNCH = launchMarket();
const nvda = market(
  usd8(LAUNCH.reference),
  [usd8(LAUNCH.strike)],
  VOLS.NVDA as number,
  SMALL,
  null,
);
const buy = nvda.buy(1, 2);
const two = (x: number) => x.toFixed(2);

describe("the worked example: 2 Yes shares of the launch market on NVDA", () => {
  test("the second audit's figures come out of the same maths: its strike lies 1.5% under the price at listing", () => {
    const at = (budget: bigint) =>
      two(market(10n ** 12n, [985n * 10n ** 9n], 300, budget, [0.38, 0.62]).buy(1, 100).cost);
    expect([at(140_000_000n), at(250_000_000n)]).toEqual(["70.95", "67.24"]);
  });

  test("the launch of the texts is the launch manifest's", () => {
    expect(manifest.canary.budgetAbove).toBe(String(SMALL));
    expect(manifest.template).toEqual({ strikeBps: [0], edgeBps: [] });
    expect(manifest.pool.openingAmount).toBe(String(launch.pool * 1e6));
    expect(manifest.assets.NVDA.tickPrice8).toBe(launch.tick * 1e8);
    expect(Object.keys(manifest.assets)).toEqual(["NVDA", "TSLA", "PLTR"]);
  });

  test("the strike is the price at listing, rounded to the tick", () => {
    expect([LAUNCH.reference, LAUNCH.strike]).toEqual([187.19, 187]);
    for (const text of [README, STORIES]) expect(text).toContain("above $187.00");
  });

  test("the README, the case study and the strike note show what the contract charges", () => {
    const total = buy.cost + buy.fee(FEE);
    const [cost, sum, fee] = [two(buy.cost), two(total), buy.fee(FEE).toFixed(4)];
    const after = `${(buy.after * 100).toFixed(1)}¢`;
    expect(README).toContain(
      `buying 2 YES costs ${cost} USDC plus the 0.25% launch fee of ${fee} USDC`,
    );
    expect(README).toContain(`and moves YES to about ${two(buy.after)}`);
    expect(README).toContain(`pays up to ${two(buy.fee(FEE + RAMP))} USDC in fees`);
    expect(STORIES).toContain(`A ${sum} USDC ticket`);
    expect(STORIES).toContain(`A 2-share buy costs ${cost} USDC before fees`);
    expect(STORIES).toContain(`not ${two(2 * Number(two(nvda.opening[1] as number)))}`);
    expect(STORIES).toContain(`fee adds ${fee} USDC`);
    expect(STORIES).toContain(`the entry cost at ${sum} USDC`);
    expect(STORIES).toContain(`the next Yes quote at about ${after}`);
    expect(STORIES).toContain(`leaves a gain of ${two(2 - total)} USDC`);
    expect(STORIES).toContain(`loses the ${sum} USDC paid`);
    // A tie pays the opening price, whatever was paid.
    const tie = 2 * (nvda.opening[1] as number);
    expect(STORIES).toContain(`so the ticket gives back ${two(tie)} USDC and the ${fee} USDC fee`);
    expect(STORIES).toContain(`That is ${two(buy.cost - tie)} USDC less than the shares cost`);
    expect(EDITORIAL).toContain(`costs about ${cost} USDC before fees`);
    expect(EDITORIAL).toContain(`${Math.round((buy.cost / 2) * 100)}¢ a share on average`);
    expect(EDITORIAL).toContain(`the total still rounds to ${sum} USDC`);
    expect(EDITORIAL).toContain(`quotes Yes at about ${after}`);
    expect(EDITORIAL).toContain(`would add up to ${two(buy.fee(RAMP))} USDC`);
    expect(FEE).toBe(25);
  });

  test("what 1 USDC does to the price", () => {
    const p = nvda.opening[1] as number;
    // Shares for 1 USDC: b ln(1 + (e^(1/b) - 1) / p).
    const shares = nvda.b * Math.log(1 + Math.expm1(1 / nvda.b) / p);
    const after = nvda.buy(1, shares);
    expect(after.cost).toBeCloseTo(1, 4);
    expect([Math.round(p * 100), Math.round(after.after * 100)]).toEqual([51, 61]);
    expect(README).toContain("A buy of 1 USDC moves it from 0.51 to about 0.61.");
    expect(STORIES).toContain("1 USDC of Yes moves the price from 51¢ to about 61¢");
  });

  test("the depth: b from the budget and the lowest opening price", () => {
    const [no, yes] = nvda.opening as [number, number];
    expect(README).toContain(
      `opens at about ${two(yes)} and ${two(no)}, so it has b ≈ ${nvda.b.toFixed(1)} shares`,
    );
    expect(README).toContain("can lose at most 3 USDC");
    expect(README).toContain(
      "A pool of 100 USDC from the team, open to others up to a cap, and 3 USDC for each market.",
    );
    expect(EDITORIAL).toContain(`at about ${Math.round(yes * 100)}¢ and ${Math.round(no * 100)}¢`);
    expect(EDITORIAL).toContain(`liquidity parameter of about ${nvda.b.toFixed(1)} shares`);
    expect(LAUNCH.b).toBeCloseTo(nvda.b, 4);
    expect(quote(LAUNCH, [], 0, 2, "Buy")?.total).toBeCloseTo(buy.cost + buy.fee(FEE), 5);
    for (const text of [README, EDITORIAL, STORIES])
      expect(text).not.toMatch(/2,000 USDC|2,885|71\.13|71\.31|100 YES|118 shares|ln\(n\)/);
  });

  test("the range note is the paper desk's", () => {
    const tsla = market(usd8(400), [usd8(394), usd8(406)], VOLS.TSLA as number, PAPER, null);
    const [low, mid, high] = tsla.opening.map((p) => `${Math.round(p * 100)}¢`);
    expect(EDITORIAL).toContain(
      "The launch has no range markets; the paper desk shows them with 140 USDC each.",
    );
    expect(EDITORIAL).toContain(`They start at about ${low}, ${mid} and ${high}.`);
    expect(EDITORIAL).toContain(`bucket cost about ${two(tsla.buy(1, 50).cost)} USDC before fees`);
  });

  test("wherever the paper desk shows a size it says that it is another template", () => {
    expect(paperTemplate).toContain(`seven markets a stock with ${marketBudget} USDC each`);
    expect(paperTemplate).toContain(`one market a stock with ${launch.budget} USDC`);
    expect(strikeLevels.length + 1).toBe(7);
    expect(STORIES).toContain(paperTemplate);
    for (const f of ["Terminal.jsx", "MarketInstruments.jsx"])
      expect(file(`apps/site/src/${f}`)).toContain("{paperTemplate}");
  });
});

describe("the paper desk prices like the contract", () => {
  test("the launch fee and volatilities", () => {
    expect(baseFeeBps).toBe(FEE);
    for (const a of universe)
      expect([a.ticker, a.volBps]).toEqual([a.ticker, VOLS[a.ticker as string]]);
  });

  test("the example, to a hundredth of a cent", () => {
    const m = contract(universe[0], "Strike");
    const q = quote(m, [], 0, 100, "Buy");
    const exact = market(usd8(187.19), [usd8(190)], VOLS.NVDA as number, PAPER, [0.38, 0.62]);
    const fill = exact.buy(1, 100);
    expect(m.b).toBeCloseTo(exact.b, 3);
    expect(q?.value).toBeCloseTo(fill.cost, 4);
    expect(q?.total).toBeCloseTo(fill.cost + fill.fee(FEE), 4);
    expect(q?.priceAfter).toBeCloseTo(fill.after, 5);
  });

  test("the depth of every market of every stock", () => {
    for (const a of universe)
      for (const level of [...strikeLevels, "daily"] as const) {
        const m = contract(a, level === "daily" ? "Range" : "Strike", level as string);
        const edges = (level === "daily" ? (m.boundaries as number[]) : [m.strike as number]).map(
          usd8,
        );
        const exact = market(usd8(m.reference as number), edges, a.volBps as number, PAPER, null);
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
