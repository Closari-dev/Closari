// The growth targets and safety stops of Backend §12 (M8 spec D43, §10.3), in one table: /v1/stats evaluates them and
// the site's stats page words them. Days count from the launch date D. Volumes are USDC base units as decimal strings,
// the form the API sends.

/** Below the threshold on day D + offsetDays: the pivot decided in advance. */
export type Threshold =
  | { metric: "uniqueWallets"; offsetDays: number; threshold: number }
  | { metric: "cumulativeVolume"; offsetDays: number; threshold: string }
  | { metric: "activeMarkets7dAvg"; offsetDays: number; threshold: number };

/** None for the small launch of 2026-12-28 (user decision, 2026-12-24): with three markets a day and a pool of 100 USDC the
 *  figures of the large launch say nothing. Those stay on record in the M8 spec, §10.3. */
const thresholds: readonly Threshold[] = [];
/** Shown while there are none. */
export const THRESHOLDS_NOTE =
  "This is a small test launch. Growth targets will follow when the pool gets larger.";

export const KILL_CRITERIA = {
  thresholds,
  /** A market is active in a day when it reaches either figure. */
  activeMarket: { minTrades: 10, minGross: "1000000000" },
  /** Listings pause when one of these is exceeded, whatever the growth figures say. Days are trading days. */
  safetyStops: {
    /** Voided token-days, in percent of the day's final ones, on each of `days` consecutive days. A tie does not count as
     *  void: it voids one market, and the stock's day is final at a price, so it counts below the line only. */
    dayVoids: { abovePct: 10, days: 3 },
    /** Pool loss on voided markets, in percent of their budgets, summed over `days` days. */
    voidLoss: { abovePct: 25, days: 5 },
  },
} as const;
