import type { Geo } from "./api/types.ts";

export type Action =
  | "buy"
  | "sell"
  | "claim"
  | "withdrawInstant"
  | "requestWithdraw"
  | "claimWithdrawal"
  | "deposit"
  | "stake"
  | "unstake";
export type GeoState =
  | { kind: "open" }
  | { kind: "blocked"; country: string | null }
  /** The API could not determine the country, and takes no buys then. */
  | { kind: "noCountry" }
  | { kind: "unknown" };

export function geoState(g: Geo | null, error: boolean): GeoState {
  if (error || g === null) return { kind: "unknown" };
  if (!g.blocked) return { kind: "open" };
  return g.reason === "noCountry" ? { kind: "noCountry" } : { kind: "blocked", country: g.country };
}

const NEEDS_OPEN: ReadonlySet<Action> = new Set<Action>(["buy", "deposit", "stake"]);

/** Exits are never gated; only the actions that add exposure or stake need an open state. */
export function allows(state: GeoState, a: Action): boolean {
  return state.kind === "open" || !NEEDS_OPEN.has(a);
}

export const REGION_UNKNOWN =
  "Region check unavailable. New positions are paused until it can be read.";

export const REGION_BUY = "New positions are not available from your region.";
export const NO_COUNTRY_BUY =
  "Your country could not be determined, so new positions are not available. Everything you hold can still be sold or claimed.";

/** The notice above the pages; null when everything is open. */
export function geoNotice(state: GeoState): string | null {
  const exits = "You can still sell, claim, withdraw from the pool and unstake.";
  switch (state.kind) {
    case "open":
      return null;
    case "unknown":
      return REGION_UNKNOWN;
    case "noCountry":
      return `Your country could not be determined, so new positions, deposits and new stakes are not available. ${exits}`;
    case "blocked":
      return `New positions and deposits are not available from your region${state.country ? ` (${state.country})` : ""}. ${exits}`;
  }
}

/** The sentence shown in place of an action the policy refuses; null when `allows` lets it through. */
export function geoBlockedText(state: GeoState, a: Action): string | null {
  if (allows(state, a)) return null;
  if (state.kind === "unknown") return REGION_UNKNOWN;
  if (state.kind === "noCountry" && a === "stake")
    return "Your country could not be determined, so new stakes are not available.";
  if (state.kind === "noCountry" && a === "deposit")
    return "Your country could not be determined, so deposits are not available. Withdrawals stay open.";
  if (state.kind === "noCountry") return NO_COUNTRY_BUY;
  if (a === "stake") return "New stakes are not available from your region.";
  if (a === "deposit") return "Deposits are not available from your region. Withdrawals stay open.";
  if (a === "buy") return REGION_BUY;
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
