import type { Pool, PoolChange } from "./api/types.ts";
import { bpsChange, formatUnits6 } from "./format.ts";

/** HousePool.DEAD_SHARES, a constant in the contract: burnt from the first deposit. */
export const DEAD_SHARES = 1_000n;
const BPS = 10_000n;

export type DepositPreview =
  | { shares: bigint }
  | { error: "FirstDepositTooSmall" | "PoolInsolvent" };

/** Shares per HousePool._deposit: supply 0 → assets − DEAD_SHARES, else floor(assets × supply / navDeposit). */
export function previewDeposit(assets: bigint, navDeposit: bigint, supply: bigint): DepositPreview {
  if (supply === 0n) {
    if (assets <= DEAD_SHARES) return { error: "FirstDepositTooSmall" };
    return { shares: assets - DEAD_SHARES };
  }
  if (navDeposit === 0n) return { error: "PoolInsolvent" };
  return { shares: (assets * supply) / navDeposit };
}

/** Per HousePool.withdrawInstant: gross = floor(shares × navInstant / supply), fee = ceil(gross × bps / 10,000). */
export function previewInstant(
  shares: bigint,
  navInstant: bigint,
  supply: bigint,
  exitFeeBps: number | bigint,
): { gross: bigint; fee: bigint; net: bigint } {
  const gross = supply === 0n ? 0n : (shares * navInstant) / supply;
  const fee = (gross * BigInt(exitFeeBps) + BPS - 1n) / BPS;
  return { gross, fee, net: gross - fee };
}

/** What instant withdrawals can draw: free cash less the queue estimate (queued exits rank ahead), floored at 0. */
export function instantRoom(freeCash: bigint, queueEstimate: bigint): bigint {
  return freeCash > queueEstimate ? freeCash - queueEstimate : 0n;
}

export type DepositGate =
  | { kind: "open" }
  | { kind: "frozen" }
  | { kind: "pausing"; from: number }
  | { kind: "unknown" };

/** Chain time only: the latest block timestamp against the API's deposit freeze time. */
export function depositGate(freezeFrom: number | null, blockTs: number | null): DepositGate {
  // M5a sends null when no freeze is set (HousePool's type(uint64).max). That value, were it ever passed through as
  // a number, is not a safe integer: it is read as open too.
  if (freezeFrom === null || !Number.isSafeInteger(freezeFrom)) return { kind: "open" };
  if (blockTs === null) return { kind: "unknown" };
  return blockTs >= freezeFrom ? { kind: "frozen" } : { kind: "pausing", from: freezeFrom };
}

export const NO_HISTORY = "Not enough history yet";
export const PAST_NOT_FORECAST = "past change, not a forecast";
export const POOL_RISK =
  "Pool shares can fall. Each market can cost the pool up to its full budget.";

const WINDOWS: readonly ["days7" | "days30" | "sinceStart", string][] = [
  ["days7", "Past 7 days"],
  ["days30", "Past 30 days"],
  ["sinceStart", "Since the pool started"],
];

/** Past changes in NAV per share at the deposit basis, one line per window. Nothing per year. */
export function changeLines(changes: Pool["changes"]): { label: string; value: string }[] {
  return WINDOWS.map(([key, label]) => {
    const c: PoolChange | null = changes[key];
    const bps = c?.navPerShareDeposit.changeBps ?? null;
    return { label, value: bps === null ? NO_HISTORY : bpsChange(bps) };
  });
}

/** NAV per share (6-decimal USDG per share), or a dash when the pool has no shares. */
export function navPerShareText(v: string | null): string {
  return v === null ? "—" : `${formatUnits6(BigInt(v), 6)} USDG`;
}

/**
 * The pool shares a withdrawal may use: the on-chain balanceOf when it has been read (the chain is
 * the authority, and exits must not wait on the API), else the API's figure, else null (unknown).
 */
export function heldShares(
  apiShares: string | null | undefined,
  chainShares: bigint | null | undefined,
): bigint | null {
  if (chainShares !== null && chainShares !== undefined) return chainShares;
  if (apiShares !== null && apiShares !== undefined) return BigInt(apiShares);
  return null;
}
