/** The margin on a gas estimate, in bps. */
export const GAS_MARGIN_BPS = 2_500n;
/** Added on top. The earliest trade from 8:30 ET on writes the cumulative prices for the void window, and a trade in a later
 *  second than the one before it writes the running sums. An estimate made before 8:30, in the second of the last trade, has
 *  neither: a buy then needs up to 72,000 gas more than its estimate (apps/api/test/db/trade.test.ts), and 25% of a small
 *  estimate does not cover that. Gas that is not used is not paid. */
export const GAS_EXTRA = 80_000n;

/** The gas limit of a trade: its estimate with the margin, rounded up, and GAS_EXTRA. */
export const gasLimit = (estimate: bigint, marginBps: bigint = GAS_MARGIN_BPS): bigint =>
  (estimate * (10_000n + marginBps) + 9_999n) / 10_000n + GAS_EXTRA;
