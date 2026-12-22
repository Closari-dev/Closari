// The kill criteria and safety stops of Backend §12 (M8 spec D43, §10.3), in one table: /v1/stats evaluates them and
// the site's stats page words them. Days count from the launch date D. Volumes are USDG base units as decimal strings,
// the form the API sends.
export const KILL_CRITERIA = {
  /** Below the threshold on day D + offsetDays: the pivot decided in advance. */
  thresholds: [
    { metric: "uniqueWallets", offsetDays: 14, threshold: 250 },
    { metric: "cumulativeVolume", offsetDays: 30, threshold: "500000000000" },
    { metric: "activeMarkets7dAvg", offsetDays: 60, threshold: 15 },
  ],
  /** A market is active in a day when it reaches either figure. */
  activeMarket: { minTrades: 10, minGross: "1000000000" },
  /** Listings pause when one of these is exceeded, whatever the growth figures say. Days are trading days. */
  safetyStops: {
    /** Voided token-days, in percent of the day's final ones, on each of `days` consecutive days. */
    dayVoids: { abovePct: 10, days: 3 },
    /** Pool loss on voided markets, in percent of their budgets, summed over `days` days. */
    voidLoss: { abovePct: 25, days: 5 },
  },
} as const;
