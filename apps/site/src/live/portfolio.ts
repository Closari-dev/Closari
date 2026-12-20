import type { Address } from "viem";
import type { BuilderInfo, ClaimableEntry, Kind, PnlRow } from "./api/types.ts";

export const DEFERRED_TEXT =
  "The USDG transfer was refused (for example, a frozen wallet). It stays claimable; try again later.";

/** Markets with something to claim, in API order, each once. Deferred entries can be retried. */
export function claimMarkets(entries: readonly ClaimableEntry[]): Address[] {
  const seen = new Set<string>();
  const out: Address[] = [];
  for (const e of entries) {
    const key = e.market.toLowerCase();
    if (BigInt(e.amount) <= 0n || seen.has(key)) continue;
    seen.add(key);
    out.push(e.market);
  }
  return out;
}

/** Builder accruals that FeeRouter.claimBuilder can pay now. */
export function builderMarkets(info: BuilderInfo | null): Address[] {
  if (!info) return [];
  return [...new Set(info.accruals.filter((a) => a.claimable && !a.claimed).map((a) => a.market))];
}

export function hasAccruals(info: BuilderInfo | null): boolean {
  return !!info && info.accruals.length > 0;
}

/** Outcome names without the market's edges: strike Yes/No, up/down Up/Down, range buckets by number. */
export function outcomeLabel(kind: Kind, outcome: number): string {
  if (kind === "ABOVE")
    return outcome === 0 ? "Yes" : outcome === 1 ? "No" : `Outcome ${outcome + 1}`;
  if (kind === "UPDOWN")
    return outcome === 0 ? "Up" : outcome === 1 ? "Down" : `Outcome ${outcome + 1}`;
  return `Bucket ${outcome + 1}`;
}

export type PnlTotals = {
  paid: bigint;
  received: bigint;
  claimed: bigint;
  /** Sum over markets with a result at final; null when none has one yet. */
  resultAtFinal: bigint | null;
};

export function pnlTotals(rows: readonly PnlRow[]): PnlTotals {
  let paid = 0n;
  let received = 0n;
  let claimed = 0n;
  let result: bigint | null = null;
  for (const r of rows) {
    paid += BigInt(r.paid);
    received += BigInt(r.received);
    claimed += BigInt(r.claimed);
    if (r.resultAtFinal !== null) result = (result ?? 0n) + BigInt(r.resultAtFinal);
  }
  return { paid, received, claimed, resultAtFinal: result };
}
