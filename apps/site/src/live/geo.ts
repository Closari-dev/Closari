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

export const REGION_UNKNOWN =
  "Region check unavailable. New positions are paused until it can be read.";

/** The sentence shown in place of an action the policy refuses; null when `allows` lets it through. */
export function geoBlockedText(state: GeoState, a: Action): string | null {
  if (allows(state, a)) return null;
  if (state.kind === "unknown") return REGION_UNKNOWN;
  if (a === "stake") return "New stakes are not available from your region.";
  if (a === "buy" || a === "deposit") return "New positions are not available from your region.";
  return "This action is not available from your region.";
}

/** An action the region policy refuses, re-checked where the action starts (defence in depth). */
export class GeoRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GeoRefused";
  }
}

/** Throws GeoRefused with the region sentence when `allows` refuses the action. */
export function requireAllowed(state: GeoState, a: Action): void {
  const text = geoBlockedText(state, a);
  if (text !== null) throw new GeoRefused(text);
}
