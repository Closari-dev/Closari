import type { Pool } from "./api/types.ts";
import { bpsChange, etDateTime, formatUnits6 } from "./format.ts";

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

export const NO_HISTORY = "No history yet";

export type ReturnLine = {
  label: string;
  value: string;
  /** The two moments the return was measured between. */
  span: string | null;
  negative: boolean;
};

/** The measured pool return, one line per window. Nothing per year, and no number before there are 7 days of history. */
export function returnLines(r: Pool["poolReturn"]): ReturnLine[] {
  const line = (label: string, w: Pool["poolReturn"]["days7"], none: string): ReturnLine =>
    w === null
      ? { label, value: none, span: null, negative: false }
      : {
          label,
          value: bpsChange(w.bps),
          span: `${etDateTime(w.from)} to ${etDateTime(w.to)}`,
          negative: w.bps < 0,
        };
  return [
    line("Last 7 days", r.days7, NO_HISTORY),
    line("Last 30 days", r.days30, r.days7 ? "Less than 30 days of history" : NO_HISTORY),
  ];
}

export type OpeningView = { amount: bigint; held: bigint; percent: number; reached: boolean };

/** Progress towards the opening amount; null when none is set or a market has been listed. */
export function openingView(o: Pool["opening"]): OpeningView | null {
  if (!o || o.listed) return null;
  const amount = BigInt(o.amount);
  const held = BigInt(o.heldAmount);
  const reached = held >= amount;
  // Rounded down, so 100% is never shown before the amount is there.
  return { amount, held, percent: reached ? 100 : Number((held * 100n) / amount), reached };
}

/** The most the newest listed day can cost, and its share of the pool's USDG (rounded up); null before any listing. */
export function lossView(
  p: Pick<Pool, "dayLoss" | "freeCash" | "reserved">,
): { date: string; markets: number; budget: bigint; percent: number | null } | null {
  if (!p.dayLoss) return null;
  const budget = BigInt(p.dayLoss.budget);
  const total = BigInt(p.freeCash) + BigInt(p.reserved);
  // After a loss the day's budgets can exceed what is left: a share above 100% says nothing.
  const percent =
    total >= budget && total > 0n ? Number((budget * 100n + total - 1n) / total) : null;
  return { date: p.dayLoss.date, markets: p.dayLoss.markets, budget, percent };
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
