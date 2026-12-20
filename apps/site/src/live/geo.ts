import type { Geo } from "./api/types.ts";

export type Action =
  | "buy"
  | "sell"
  | "claim"
  | "deposit"
  | "withdrawInstant"
  | "requestWithdraw"
  | "claimWithdrawal"
  | "stake"
  | "unstake";
export type GeoState =
  | { kind: "open" }
  | { kind: "blocked"; country: string | null }
  | { kind: "unknown" };

export function geoState(g: Geo | null, error: boolean): GeoState {
  if (error || g === null) return { kind: "unknown" };
  return g.blocked ? { kind: "blocked", country: g.country } : { kind: "open" };
}

const NEEDS_OPEN: ReadonlySet<Action> = new Set<Action>(["buy", "deposit", "stake"]);

/** Exits are never gated; only the actions that add exposure or stake need an open state. */
export function allows(state: GeoState, a: Action): boolean {
  return state.kind === "open" || !NEEDS_OPEN.has(a);
}
