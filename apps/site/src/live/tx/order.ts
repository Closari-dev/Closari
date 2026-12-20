export const SLIPPAGE_DEFAULT_BPS = 50;
export const SLIPPAGE_MIN_BPS = 10;
export const SLIPPAGE_MAX_BPS = 500;
export const DEADLINE_SECONDS = 120;

export function clampSlippage(bps: number): number {
  if (Number.isNaN(bps)) return SLIPPAGE_DEFAULT_BPS;
  return Math.min(SLIPPAGE_MAX_BPS, Math.max(SLIPPAGE_MIN_BPS, Math.round(bps)));
}

export function maxTotalFor(total: bigint, slippageBps: number): bigint {
  const num = total * BigInt(10_000 + slippageBps);
  return (num + 9_999n) / 10_000n;
}

export function minNetFor(total: bigint, slippageBps: number): bigint {
  return (total * BigInt(10_000 - slippageBps)) / 10_000n;
}

export function minOut(expected: bigint, slippageBps: number): bigint {
  return minNetFor(expected, slippageBps);
}

/** Chain time only: the latest block timestamp, never the wall clock. */
export function deadlineFor(latestBlockTs: number, haltTs: number): bigint {
  const d = Math.min(latestBlockTs + DEADLINE_SECONDS, haltTs - 1);
  if (d <= latestBlockTs) throw new RangeError("halted");
  return BigInt(d);
}
