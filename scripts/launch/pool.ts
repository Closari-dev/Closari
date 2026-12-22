// What the pool can back: the least budget that opens a market (PriorMath.liquidity), the pool that a day of markets needs
// and what a pool of a given size carries (HousePool.allocate). All amounts are USDG base units.
import { lmsr } from "@closari/core";
import { CAPS } from "./caps.ts";

const { B_MIN, PRIOR_MIN } = CAPS["lib/Constants.sol"];
const { BPS } = CAPS["HousePool.sol"];
const { Dec } = lmsr;

export type Template = { strikeBps: readonly number[]; edgeBps: readonly number[] };
export type Budgets = { budgetAbove: bigint; budgetRange: bigint };
export type Limits = { maxBudgetBps: number; maxReservedBps: number };

/** What the pool has to spare over a full day's budgets: its value moves with trades and payouts. */
export const POOL_MARGIN_PERCENT = 10;
/** Budgets for a pool size are given in whole steps of 10 USDG. */
const BUDGET_STEP = 10_000_000n;
const CENT = 10_000n;

/** The largest amount of a list; 0 for an empty one. */
export function largest(list: readonly bigint[]): bigint {
  let most = 0n;
  for (const amount of list) if (amount > most) most = amount;
  return most;
}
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
const known = new Map<string, bigint>();
/**
 * The least budget of the market that is split at `bps` from the reference price: one strike, or the edges of a RANGE
 * market. The contract's normal distribution is an approximation, good to 7.5e-8, which moves this by less than 0.001 USDG;
 * the result is rounded up to a cent beyond that. The strikes are taken as given: the tick's rounding can ask for more.
 */
export function leastBudget(bps: readonly number[], volBps: number): bigint {
  const key = `${bps.join()}|${volBps}`;
  const before = known.get(key);
  if (before !== undefined) return before;
  const at = bps.map((b) => (REFERENCE * BigInt(10_000 + b)) / 10_000n);
  const lowest = Dec.min(...lmsr.rawPrior(REFERENCE, at, volBps));
  const exact = Dec.ln(new Dec(1).div(lowest.gt(0) ? lowest : 1e-18)).mul(B_MIN.toString());
  const cents = (BigInt(exact.ceil().toFixed(0)) + 1_000n + CENT - 1n) / CENT;
  const least = cents * CENT < MIN_BUDGET ? cents * CENT : MIN_BUDGET;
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

const upTo = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;
/** The pool for a day whose largest market has the budget `most`, and all of whose budgets together are `cost`. */
function neededFor(most: bigint, cost: bigint, limits: Limits) {
  const margin = BigInt(100 + POOL_MARGIN_PERCENT);
  return {
    forLargest: upTo(most * BigInt(BPS), BigInt(limits.maxBudgetBps)) + cost,
    forDay: upTo(cost * BigInt(BPS) * margin, BigInt(limits.maxReservedBps) * 100n),
    cost,
  };
}
/**
 * The pool that a day of markets needs:
 * - `forLargest`: its largest market stays within maxBudgetBps of the pool's value even after a day that cost the pool all
 *   it can. Otherwise one bad day closes the markets, and trades of a few USDG could keep the last stock from being listed.
 * - `forDay`: all its markets together stay within maxReservedBps, with the margin.
 * A market never costs more than its budget, so `cost` is the most the day can cost the pool.
 */
export const poolNeeded = (day: readonly bigint[], limits: Limits) =>
  neededFor(largest(day), sum(day), limits);

type Offer = {
  template: Template;
  limits: Limits;
  /** The stocks by ticker, in the order in which they join, each with its volatility. */
  vols: Record<string, number>;
  /** The budget per market; without it, the largest, in whole steps, with which the pool carries `least` stocks. */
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
    const { forLargest, forDay } = neededFor(budget, budget * markets * BigInt(stocks), limits);
    return largest([forLargest, forDay]) <= pool;
  };
  // The need rises with the budget: halve the range of steps until the largest one that fits is left.
  let [steps, tooMany] = [0n, pool / BUDGET_STEP + 1n];
  while (tooMany - steps > 1n) {
    const middle = (steps + tooMany) / 2n;
    if (fits(middle * BUDGET_STEP, least)) steps = middle;
    else tooMany = middle;
  }
  const budget = wanted ?? steps * BUDGET_STEP;
  const opens = (vol: number) => {
    const { budgetAbove, budgetRange } = leastBudgets(template, vol);
    return budgetAbove <= budget && budgetRange <= budget;
  };
  const stocks = Object.keys(vols)
    .filter((ticker) => opens(vols[ticker] as number))
    .filter((_, i) => fits(budget, i + 1));
  return { budget, stocks, cost: budget * markets * BigInt(stocks.length) };
}
