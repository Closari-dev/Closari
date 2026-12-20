import type { Address } from "viem";
import type { BuilderInfo, ClaimableEntry, Kind, PnlRow, Position } from "./api/types.ts";
import { shortAddress } from "./format.ts";
import { outcomeName } from "./markets.ts";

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

/** The markets FeeRouter.claimBuilder can pay now, as the API lists them, each once. */
export function builderMarkets(info: BuilderInfo | null): Address[] {
  if (!info) return [];
  const seen = new Set<string>();
  return info.claimable.filter((m) => {
    const k = m.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export function hasAccruals(info: BuilderInfo | null): boolean {
  return !!info && info.accruals.length > 0;
}

/** Outcome names without the market's edges, by on-chain index: strike 1 Yes / 0 No, up/down 1 Up / 0 Down,
 *  range buckets by number. */
export function outcomeLabel(kind: Kind, outcome: number): string {
  return outcomeName(kind, outcome);
}

/** "NVDA 2026-11-24" from the account's positions (claims and P&L rows carry only the market). */
export function marketName(
  market: Address,
  positions: readonly Pick<Position, "market" | "ticker" | "date">[],
): string {
  const k = market.toLowerCase();
  const p = positions.find((x) => x.market.toLowerCase() === k);
  if (!p) return shortAddress(market);
  return `${p.ticker ?? shortAddress(market)} ${p.date}`;
}

export type PnlTotals = {
  paid: bigint;
  received: bigint;
  claimed: bigint;
  /** Sum over final markets with a result; null when none has one yet. */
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
    if (r.basis === "FINAL" && r.result !== null) result = (result ?? 0n) + BigInt(r.result);
  }
  return { paid, received, claimed, resultAtFinal: result };
}
