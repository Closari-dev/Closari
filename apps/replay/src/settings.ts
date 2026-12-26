// What a replay sets the contracts to. Everything else about a token-day comes from the dataset.
import { lmsr, strikes } from "@closari/core";
import config from "../../../contracts/config/assets.4663.json";
import onBase from "../../../contracts/config/assets.8453.json";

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
  /** The most that the report's gate for ABOVE markets void in the tie zone allows (M8 spec §6.6), a share of 1. The gate
   *  takes the lower one of this and `tieRule`; null: `tieRule` alone. */
  aboveTieLimit: number | null;
  /** USDG for one transaction of the simulation's skilled trader. */
  gas: number;
  /** USDG in the pool when the simulation starts. Without it: a pool that survives the worst day the budgets allow. */
  pool?: number;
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
    gas: 0.5,
  },
  /** The launch on Base with a pool of 100 USDC (decision of 2026-12-26): six stocks, one market each, at the price of the
   *  listing, 2 USDC each and no range. The report of the old chain (replay/reports/2026-12-21.md) had three stocks at 3.
   *  300,000 gas at the chain's 0.02 gwei is about 0.02 USDG: the 0.50 of the others would hide trades on markets this
   *  small. */
  launch: {
    strikeBps: [0],
    edgeBps: [],
    budget: 2_000_000n,
    stocks: ["NVDA", "TSLA", "AMZN", "GOOGL", "INTC", "MSTR"],
    baseFeeBps: 25,
    maxBudgetBps: 500,
    maxReservedBps: 2_000,
    // Decided on 2026-12-24, after the window to 2026-12-21 had shown 12.4%. The report says so.
    aboveTieLimit: null,
    gas: 0.02,
    pool: 100,
  },
  /** Three markets a stock, nine a day: the strikes at 1.5% and the range, 140 USDG each. For a larger pool. */
  nine: {
    strikeBps: [-150, 150],
    edgeBps: [-150, 150],
    budget: 140_000_000n,
    stocks: ["NVDA", "TSLA", "PLTR"],
    baseFeeBps: 25,
    maxBudgetBps: 500,
    maxReservedBps: 5_000,
    aboveTieLimit: 0.1,
    gas: 0.5,
    pool: 5_000,
  },
};
export type Profile = "production" | "launch" | "nine";
export const isProfile = (name: string): name is Profile => Object.hasOwn(PROFILES, name);

/** The volatility of a made-up ticker. */
const SYNTHETIC_VOL_BPS = 300;
/** The stocks that are configured on both chains have the same setting on both (chains.test.ts). */
const VOL_BPS: Record<string, number> = { ...config.volBps, ...onBase.volBps };
export const volBpsOf = (ticker: string): number => VOL_BPS[ticker] ?? SYNTHETIC_VOL_BPS;

/** What the model of the opening prices expects of a stock's ABOVE markets: the share that ends in the tie zone, when the
 *  price moves from the listing to the bell with the configured volatility. The mean over the template's strikes. */
export function expectedTies(
  strikeBps: readonly number[],
  volBps: number,
  tieBandBps: number,
): number {
  const shares = strikeBps.map((bps) => {
    const strike = 1 + bps / 10_000;
    const band = (strike * tieBandBps) / 10_000;
    const [, inside = 0] = lmsr.rawPriorFast(1, [strike - band, strike + band], volBps / 10_000);
    return inside;
  });
  return shares.reduce((a, b) => a + b, 0) / shares.length;
}

/** How often each stock closed within the tie zone of the day before, on the 1,157 trading days to 2026-08-07. For the
 *  report's words only, no limit uses it. From tie-rate.ts, on record in docs/measurements/2026-12-25-base-feeds.md. */
export const FIVE_YEAR_TIES: Readonly<Record<string, number>> = {
  NVDA: 159 / 1_157,
  TSLA: 167 / 1_157,
  PLTR: 152 / 1_157,
  AMZN: 252 / 1_157,
  GOOGL: 268 / 1_157,
  INTC: 191 / 1_157,
  MSTR: 102 / 1_157,
};

/** The settlement price against the exchange's closing price on Base, for the launch's six stocks on the 95 days to 2026-12-23. From
 *  precision.ts, on record in the same file. The closes are not ours to publish, so a report cannot work this out again. */
export const CLOSE_DISTANCE_ON_BASE = {
  stocks: ["NVDA", "TSLA", "AMZN", "GOOGL", "INTC", "MSTR"],
  stockDays: 570,
  within95: 0.0042,
  overHalfPercent: 7,
  overOnePercent: 1,
  largest: { share: 0.0137, ticker: "INTC", iso: "2026-10-30" },
  /** Stock days with a winner, and those on which the closing price lay on the other side of the strike. */
  withWinner: 474,
  otherSide: 0,
  /** Ties, and those on which the two prices lay on different sides. */
  ties: 92,
  tiesOtherSide: 16,
};

export type TieRule = { expected: number; standardError: number; limit: number };
/** The limit that follows from the template: the expected share plus two standard errors for this number of markets,
 *  rounded up to a whole percent. Nothing in it looks at how the markets ended. Null without a market. */
export function tieRule(stocks: readonly { markets: number; expected: number }[]): TieRule | null {
  const n = stocks.reduce((a, s) => a + s.markets, 0);
  if (n === 0) return null;
  const mean = (of: (p: number) => number) =>
    stocks.reduce((a, s) => a + s.markets * of(s.expected), 0) / n;
  const expected = mean((p) => p);
  const standardError = Math.sqrt(mean((p) => p * (1 - p)) / n);
  return { expected, standardError, limit: Math.ceil((expected + 2 * standardError) * 100) / 100 };
}

/** Constants.PRIOR_MIN, B_MIN and B_MAX: the lowest opening price, and the liquidity of a market in share base units. */
const PRIOR_MIN = 0.02;
const [B_MIN, B_MAX] = [1_000_000n, 1_000_000_000_000n];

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
