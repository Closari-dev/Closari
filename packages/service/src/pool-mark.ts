/** How much of the pool may be reserved, in basis points of its worth, before somebody should top it up. RESERVED_ALERT_BPS when it is
 *  set. Else it follows from the chain's own limit for all markets together (HousePool.limits): with a limit of L a day that
 *  reserves R needs a pool of R / L, and R more to need no deposit after the worst day. So the share is L / (1 + L), whatever the
 *  number of stocks and their budgets: with the launch's 20% a sixth, which is a pool of 72 USDC for a day of 12. */
export function reserveAlertBps(
  set: number | undefined,
  maxReservedBps: number | undefined,
): number {
  if (set !== undefined) return set;
  return maxReservedBps ? Math.ceil((10_000 * maxReservedBps) / (10_000 + maxReservedBps)) : 3_500;
}
