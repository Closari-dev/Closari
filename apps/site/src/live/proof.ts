// The settlement page's proof wording (spec §7.2, B25) and the in-browser check on core's verifier.
import type { Address } from "viem";
import type { Kind, Settlement, Verification } from "./api/types.ts";
import { price8ToUsd, wadToCents } from "./format.ts";
import { displayOrder, outcomeLabels, outcomeName } from "./markets.ts";

type Level = 0 | 1 | 2 | 3;

export const LEVEL_TEXT: Readonly<Record<Level, string>> = {
  0: "Not verified. The price update bytes are not in this bundle, so only the event fields were compared.",
  1: "Decoded and matched. The update was decoded and its feed, price, confidence and publish time match the on-chain record. This format carries no signature, so nothing here shows who published the price.",
  2: "Decoded, matched and Merkle-checked. The price message is included under the root in a Wormhole message from Pyth's data source. The guardian signatures were not checked, because this guardian set is not in the site's pinned list.",
  3: "Decoded, matched, Merkle-checked and signed. The Wormhole message carries a quorum of valid signatures from the guardian set pinned in this site's code.",
};

const LEVEL_2_BASE =
  "Decoded, matched and Merkle-checked. The price message is included under the root in a Wormhole message from Pyth's data source.";
/** Level 2 when the set is pinned and its signatures were counted but fell short of the quorum. */
export const LEVEL_2_PINNED_SHORT = `${LEVEL_2_BASE} The guardian signatures were checked against the guardian set pinned in this site's code and did not meet the quorum.`;
/** Level 2 when the set is pinned but failed its expiry check (M5a core), so no signature was counted. */
export const LEVEL_2_PINNED_EXPIRY = `${LEVEL_2_BASE} The guardian set is pinned in this site's code, but its expiry check did not pass, so its signatures were not counted.`;

const anyCheck = (checks: Record<string, boolean>, suffix: string, value: boolean) =>
  Object.entries(checks).some(([k, v]) => k.endsWith(suffix) && v === value);

/**
 * The level sentence for a result. Level 2 reads its checks: the fixed sentence says the set is not
 * pinned, which is false when every submission's set was pinned (`*.guardianSet` true) and the
 * signatures or the set's expiry failed instead.
 */
export function levelText(level: Level, checks: Record<string, boolean>): string {
  if (level !== 2) return LEVEL_TEXT[level];
  if (anyCheck(checks, ".guardianSet", false) || !anyCheck(checks, ".guardianSet", true)) {
    return LEVEL_TEXT[2];
  }
  if (anyCheck(checks, ".guardianSetExpiry", false)) return LEVEL_2_PINNED_EXPIRY;
  return LEVEL_2_PINNED_SHORT;
}

/** "Level N" when every check passed, "Reached level N" when one did not. */
export function levelHeading(level: Level, ok: boolean): string {
  return ok ? `Level ${level}` : `Reached level ${level}`;
}

export const SCOPE_NOTE =
  "This check runs on the bundle the API served and the guardian sets shipped with this site. It does not read the chain, so it cannot show that these transactions were mined. Use the transaction links for that.";

export const CHAIN_VOID_NOTE =
  "Corporate-action and oracle-pause voids are taken from the chain, not recomputed.";

export function recomputeText(ok: boolean | null): string {
  if (ok === null) return "Not final yet";
  return `Outcome recomputed from the price: ${ok ? "matches" : "differs from"} the on-chain result`;
}

/** A settlement row's proof cell from the row's `proofLevel` and `verifyOk` (both null until a bundle is stored):
 *  "Verified" only beside a signed level (2 or 3) whose checks all passed; level 1 carries no signature. */
export function proofCell(level: Level | null, ok: boolean | null): string {
  if (level === null) return "Not verified yet";
  if (ok === false) return `Level ${level}, checks did not pass`;
  if (level === 0) return "Level 0, not verified";
  if (ok === true) return level === 1 ? "Level 1, checks passed" : `Verified level ${level}`;
  // A stored bundle always has verify_ok: a level without it is shown bare, never as verified.
  return `Level ${level}`;
}

export const RECOMPUTE_CELL = {
  match: "Matches the on-chain result",
  differ: "Differs from the on-chain result",
  none: "Not recomputed",
} as const;

/** A settlement row's recompute cell; null means not recomputed or the proof is unverifiable. */
export function recomputeCell(matches: boolean | null): string {
  if (matches === null) return RECOMPUTE_CELL.none;
  return matches ? RECOMPUTE_CELL.match : RECOMPUTE_CELL.differ;
}

const VOID_TEXT: Readonly<Record<string, string>> = {
  NONE: "None",
  CONF_WIDE: "Confidence too wide",
  DIVERGENCE: "Chainlink divergence",
  TIE_ZONE: "Tie zone",
  CORP_ACTION: "Corporate action",
  ORACLE_PAUSED: "Oracle paused",
  NO_PRICE: "No price",
  NO_OPEN: "No opening price",
  BAD_PRICE: "Bad price",
  GUARDIAN: "Guardian void",
};

/** A void reason name as words; an unknown name is shown as the API sent it. */
export function voidText(name: string | null): string {
  if (name === null) return "None";
  return VOID_TEXT[name.toUpperCase()] ?? name;
}

export function tierText(tier: string): string {
  return tier === "NONE" ? "None" : `Tier ${tier}`;
}

/** The winning outcome in the contract's order (`outcomeLabels`): ABOVE [No, Yes], UPDOWN [Down, Up], RANGE
 *  buckets by edge. */
export function winnerLabel(kind: Kind, edges8: readonly string[], winner: number): string {
  const e = edges8.map((x) => price8ToUsd(BigInt(x)));
  const name = outcomeName(kind, winner);
  if (kind === "ABOVE" && e[0] && (winner === 0 || winner === 1))
    return `${name}, ${winner === 1 ? "above" : "below"} ${e[0]}`;
  if (kind === "UPDOWN" && (winner === 0 || winner === 1)) return name;
  if (kind === "RANGE") {
    const bucket = outcomeLabels(
      kind,
      edges8.map((x) => BigInt(x)),
    )[winner];
    if (bucket !== undefined) return bucket;
  }
  return `Outcome ${winner + 1}`;
}

/** A void's per-outcome prices, labelled and in display order (Yes, Up first; Range ascending): "Yes 70.0¢ · No 30.0¢". */
export function voidPricesText(
  kind: Kind,
  edges8: readonly string[],
  voidPricesWad: readonly string[],
): string {
  if (voidPricesWad.length === 0) return "—";
  const labels = outcomeLabels(
    kind,
    edges8.map((x) => BigInt(x)),
  );
  return displayOrder(kind, voidPricesWad.length)
    .map((i) => `${labels[i] ?? `Outcome ${i + 1}`} ${wadToCents(BigInt(voidPricesWad[i] ?? "0"))}`)
    .join(" · ");
}

export type BrowserCheck = {
  level: Level;
  ok: boolean;
  checks: [string, boolean][];
  notes: string[];
  recomputeOk: boolean | null;
  markets: { address: Address; matches: boolean | null }[];
};

/** Runs core's verifier on the served bundle. The dynamic import keeps the verifier in its own chunk. */
export async function checkInBrowser(bundle: Settlement): Promise<BrowserCheck> {
  const { proof } = await import("@closari/core");
  // The served bundle is core's Bundle (plus the indexer's summary, which the verifier ignores).
  const v = await proof.verifyBundle(bundle);
  return {
    level: v.level,
    ok: v.ok,
    checks: Object.entries(v.checks),
    notes: v.notes,
    recomputeOk: v.recomputeOk,
    markets: bundle.markets.map((m, i) => ({
      address: m.address,
      matches: v.markets[i]?.matches ?? null,
    })),
  };
}

export function disagreement(server: Verification | null, browser: BrowserCheck): string | null {
  if (!server) return null;
  if (server.level !== browser.level)
    return `The API reported level ${server.level}; this browser found level ${browser.level}.`;
  if (server.recomputeOk !== browser.recomputeOk)
    return "The API and this browser disagree on the recomputed outcome.";
  if (server.ok !== browser.ok)
    return "The API and this browser disagree on whether every check passed.";
  return null;
}
