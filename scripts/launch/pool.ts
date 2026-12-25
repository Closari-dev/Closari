// What the pool can back: the least budget that opens a market (PriorMath.liquidity), the pool that a day of markets needs
// and what a pool of a given size carries (HousePool.allocate). All amounts are USDC base units.
import { lmsr } from "@closari/core";
import pinnedAssets from "../../contracts/config/assets.8453.json";
import { CAPS } from "./caps.ts";

const { B_MIN, PRIOR_MIN } = CAPS["lib/Constants.sol"];
const { BPS } = CAPS["HousePool.sol"];
/** HousePool.DEAD_SHARES: the opening deposit gives so many shares to nobody. */
export const DEAD_SHARES = 1_000n;
const { Dec } = lmsr;

export type Template = { strikeBps: readonly number[]; edgeBps: readonly number[] };
export type Budgets = { budgetAbove: bigint; budgetRange: bigint };
export type Limits = { maxBudgetBps: number; maxReservedBps: number };

/** Budgets for a pool size are given in round amounts: steps of 10 USDC from 100 on, of 1 from 10 on, and of 0.1 below. */
const FINE_STEP = 100_000n;
const stepOf = (budget: bigint): bigint =>
  budget >= 100_000_000n ? 10_000_000n : budget >= 10_000_000n ? 1_000_000n : FINE_STEP;
/** Least budgets are rounded up to 5 cents, and no market gets less than 1 USDC: with less it has hardly any depth. */
const LEAST_STEP = 50_000n;
export const LEAST_MARKET = 1_000_000n;
/**
 * The lowest reference price for which a manifest is checked: 50 USD. Under it the tick rounds more coarsely, and the factory
 * may skip a market that the check accepted. What passes here passes at every higher price.
 */
export const LEAST_REFERENCE_PRICE8 = 5_000_000_000n;

/** An amount with 6 decimals, without the zeros at its end. */
export function amount(x: bigint): string {
  const rest = String(x % 1_000_000n)
    .padStart(6, "0")
    .replace(/0+$/, "");
  return `${(x / 1_000_000n).toLocaleString("en-US")}${rest ? `.${rest}` : ""}`;
}
export const usdc = (x: bigint): string => `${amount(x)} USDC`;

/** The largest amount of a list; 0 for an empty one. */
export function largest(list: readonly bigint[]): bigint {
  let most = 0n;
  for (const amount of list) if (amount > most) most = amount;
  return most;
}
const upTo = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;
const sum = (list: readonly bigint[]): bigint => list.reduce((a, b) => a + b, 0n);

/**
 * The budget with which every market opens, whatever its prior. PriorMath.liquidity gives b = budget / ln(1 / p) for the
 * lowest opening price p, no price is under PRIOR_MIN, and the factory skips a market whose b is under B_MIN.
 */
export const MIN_BUDGET = BigInt(
  Dec.ln(new Dec(10).pow(18).div(PRIOR_MIN.toString())).mul(B_MIN.toString()).ceil().toFixed(0),
);

/** The prior depends on the ratio of strike and reference only, so any reference price does; this one keeps every bp whole. */
const REFERENCE = 1_000_000_000_000n;
/** A strike is rounded to the tick, which moves it by half a tick at most: this much at the lowest reference price. */
const SHIFT = (REFERENCE * BigInt(pinnedAssets.tickPrice8)) / (2n * LEAST_REFERENCE_PRICE8);
const known = new Map<string, bigint>();
/**
 * The least budget of the market that is split at `bps` from the reference price: one strike, or the edges of a RANGE
 * market. The lowest opening price decides, and the tick can lower it: a strike or an edge moves by half a tick to either
 * side. A budget that is enough only for some prices would make a day's markets a matter of luck, and whoever picks the second
 * of the listing could pick which ones open (review of 2026-12-24, L-2). The contract's normal distribution is an
 * approximation, good to 7.5e-8, which moves the result by much less than the rounding up.
 */
export function leastBudget(bps: readonly number[], volBps: number): bigint {
  const key = `${bps.join()}|${volBps}`;
  const before = known.get(key);
  if (before !== undefined) return before;
  const at = bps.map((b) => (REFERENCE * BigInt(10_000 + b)) / 10_000n);
  const price = (edges: bigint[], outcome: number) =>
    lmsr.rawPrior(REFERENCE, edges, volBps)[outcome] ?? new Dec(0);
  // Each outcome at its lowest: the two at the ends with the edge moved outwards, one in between with both moved inwards.
  const outcomes = [
    price([(at[0] as bigint) - SHIFT], 0),
    price([(at.at(-1) as bigint) + SHIFT], 1),
    ...at.slice(1).map((high, i) => {
      const [low, top] = [(at[i] as bigint) + SHIFT, high - SHIFT];
      return low < top ? price([low, top], 1) : new Dec(0);
    }),
  ];
  const lowest = Dec.min(...outcomes);
  const exact = Dec.ln(new Dec(1).div(lowest.gt(0) ? lowest : 1e-18)).mul(B_MIN.toString());
  const rounded = upTo(BigInt(exact.ceil().toFixed(0)) + 1_000n, LEAST_STEP) * LEAST_STEP;
  const least = largest([LEAST_MARKET, rounded < MIN_BUDGET ? rounded : MIN_BUDGET]);
  known.set(key, least);
  return least;
}

/** The least budgets with which the factory opens every market of a stock; 0 for a kind the template does not have. */
export const leastBudgets = ({ strikeBps, edgeBps }: Template, volBps: number): Budgets => ({
  budgetAbove: largest(strikeBps.map((b) => leastBudget([b], volBps))),
  budgetRange: edgeBps.length ? leastBudget(edgeBps, volBps) : 0n,
});

/** The budgets of every market of one day, for the budgets of each stock. */
export const dayBudgets = ({ strikeBps, edgeBps }: Template, stocks: readonly Budgets[]) =>
  stocks.flatMap((b) => [
    ...strikeBps.map(() => b.budgetAbove),
    ...(edgeBps.length ? [b.budgetRange] : []),
  ]);

/** The pool for a day whose largest market has the budget `most`; `stocks` are the budgets of each stock's markets together. */
function neededFor(most: bigint, stocks: readonly bigint[], limits: Limits) {
  const cost = sum(stocks);
  // Any stock can be the last one: at worst it is the one with the smallest budgets.
  const before = largest(stocks.map((own) => cost - own));
  const forMarket = upTo(most * BigInt(BPS), BigInt(limits.maxBudgetBps));
  const forDay = upTo(cost * BigInt(BPS), BigInt(limits.maxReservedBps));
  const forAll = largest([forMarket, forDay]);
  return { afterWorstDay: forAll + cost, forLastStock: forAll + before, cost, forMarket };
}
/**
 * The pool that a day of markets needs, by HousePool.allocate: a market's budget within maxBudgetBps of the pool's value, and
 * all open budgets together within maxReservedBps.
 * - `afterWorstDay`: the whole day still fits after a day that cost the pool all it can.
 * - `forLastStock`: the day still fits when the stocks listed before the last one are as low as trades can push their value,
 *   which is by their budgets. With less, trades of a few USDC keep the last stock from being listed (M9 H12).
 * - `forMarket`: with less, not even the largest market can be listed by itself.
 * A market never costs more than its budget, so `cost` is the most the day can cost the pool.
 */
export const poolNeeded = (template: Template, stocks: readonly Budgets[], limits: Limits) => {
  const each = stocks.map((b) => dayBudgets(template, [b]));
  return neededFor(largest(each.flat()), each.map(sum), limits);
};

type Offer = {
  template: Template;
  limits: Limits;
  /** The stocks by ticker, in the order in which they join, each with its volatility. */
  vols: Record<string, number>;
  /** The budget per market; without it, the largest round one with which the pool carries `least` stocks. */
  budget?: bigint;
  least?: number;
};
/**
 * What a pool of this size carries on one day: the budget per market, the stocks that open all their markets at it and fit,
 * and the most such a day can cost. The bounds are those of poolNeeded.
 */
export function poolCarries(
  pool: bigint,
  { template, limits, vols, budget: wanted, least = 1 }: Offer,
): { budget: bigint; stocks: string[]; cost: bigint } {
  const markets = BigInt(template.strikeBps.length + (template.edgeBps.length ? 1 : 0));
  if (markets === 0n) return { budget: 0n, stocks: [], cost: 0n };
  const fits = (budget: bigint, stocks: number) => {
    const each = Array.from({ length: stocks }, () => budget * markets);
    const { afterWorstDay, forLastStock } = neededFor(budget, each, limits);
    return largest([afterWorstDay, forLastStock]) <= pool;
  };
  // The need rises with the budget: halve the range of steps until the largest one that fits is left.
  let [steps, tooMany] = [0n, pool / FINE_STEP + 1n];
  while (tooMany - steps > 1n) {
    const middle = (steps + tooMany) / 2n;
    if (fits(middle * FINE_STEP, least)) steps = middle;
    else tooMany = middle;
  }
  const most = steps * FINE_STEP;
  const budget = wanted ?? most - (most % stepOf(most));
  const opens = (vol: number) => {
    const { budgetAbove, budgetRange } = leastBudgets(template, vol);
    return budgetAbove <= budget && budgetRange <= budget;
  };
  const stocks = Object.keys(vols)
    .filter((ticker) => opens(vols[ticker] as number))
    .filter((_, i) => fits(budget, i + 1));
  return { budget, stocks, cost: budget * markets * BigInt(stocks.length) };
}
