// What a replay sets the contracts to. Everything else about a token-day comes from the dataset.
import { lmsr, strikes } from "@closari/core";
import config from "../../../contracts/config/assets.4663.json";

export type Settings = {
  strikeBps: readonly number[];
  edgeBps: readonly number[];
  /** USDG base units (6 decimals) for each market. */
  budget: bigint;
  /** The stocks that the report counts its gates on; every stock of the dataset when it names none. */
  stocks?: string[];
  /** The base fee that the simulation trades at. The ramp is 250 bps in both profiles. */
  baseFeeBps: number;
  /** The largest part of the pool, in bps, that one market's budget may take (HousePool.limits). */
  maxBudgetBps: number;
  /** The largest part of it that all budgets together may take. */
  maxReservedBps: number;
  /** The report's gate for ABOVE markets void in the tie zone (M8 spec §6.6). */
  aboveTieLimit: number;
};

export const PROFILES: Record<Profile, Settings> = {
  /** The template that the factory is deployed with (settlement spec C13), at the configured budget. */
  production: {
    strikeBps: strikes.LAUNCH_STRIKE_BPS,
    edgeBps: strikes.LAUNCH_EDGE_BPS,
    budget: BigInt(config.budget),
    baseFeeBps: 50,
    maxBudgetBps: 75,
    maxReservedBps: 4_000,
    aboveTieLimit: 0.08,
  },
  /** The small profile of the launch day: the strikes at 1.5% and the range, 140 USDG for each market. */
  launch: {
    strikeBps: [-150, 150],
    edgeBps: [-150, 150],
    budget: 140_000_000n,
    stocks: ["NVDA", "TSLA", "PLTR"],
    baseFeeBps: 25,
    maxBudgetBps: 500,
    maxReservedBps: 5_000,
    aboveTieLimit: 0.1,
  },
};
export type Profile = "production" | "launch";
export const isProfile = (name: string): name is Profile => Object.hasOwn(PROFILES, name);

/** The volatility of a made-up ticker. */
const SYNTHETIC_VOL_BPS = 300;
export const volBpsOf = (ticker: string): number =>
  (config.volBps as Record<string, number>)[ticker] ?? SYNTHETIC_VOL_BPS;

/** Constants.PRIOR_MIN, B_MIN and B_MAX: the lowest opening price, and the liquidity of a market in share base units. */
const PRIOR_MIN = 0.02;
const [B_MIN, B_MAX] = [100_000_000n, 1_000_000_000_000n];

/** The least budget, in USDG base units, with which the factory opens a market with these edges: PriorMath.liquidity needs
 *  budget / ln(1 / p) of at least B_MIN, for the lowest opening price p. */
export function leastBudget(ref8: bigint, edges8: readonly bigint[], volBps: number): bigint {
  const lowest = lmsr.Dec.min(...lmsr.rawPrior(ref8, [...edges8], volBps));
  const p = lmsr.Dec.max(lowest, PRIOR_MIN);
  return BigInt(new lmsr.Dec(1).div(p).ln().mul(B_MIN.toString()).ceil().toFixed(0));
}

/** Whether the factory opens it, or skips it for its liquidity (skip reason 2). */
export function opens(
  ref8: bigint,
  edges8: readonly bigint[],
  volBps: number,
  budget: bigint,
): boolean {
  const least = leastBudget(ref8, edges8, volBps);
  return budget >= least && budget <= (least * B_MAX) / B_MIN;
}
