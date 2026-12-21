// The settlement page's record wording (Chainlink settlement spec §11.5, §11.8, C21) and the in-browser check on
// core's verifier: level 1 on the record alone, then level 2 through this site's RPC. Level 3 never runs here.
import { type proof, settlement } from "@closari/core";
import type { Address, PublicClient } from "viem";
import type { Kind, Settlement, Verification } from "./api/types.ts";
import { etDateTime, price8ToUsd, wadToCents } from "./format.ts";
import { displayOrder, outcomeLabels, outcomeName } from "./markets.ts";

type Level = 0 | 1 | 2 | 3;

/** Core's level sentences (spec §11.5): the API, the MCP server and this page say the same thing. */
export const LEVEL_TEXT: Readonly<Record<Level, string>> = settlement.LEVEL_TEXT;

export function levelText(level: Level): string {
  return LEVEL_TEXT[level];
}

/** "Level N" when every check passed, "Reached level N" when one did not. */
export function levelHeading(level: Level, ok: boolean): string {
  return ok ? `Level ${level}` : `Reached level ${level}`;
}

export const OFFLINE_NOTE =
  "This check ran in this browser on the record the API served. It read nothing from the chain, so it cannot show that these transactions were mined or that the feed holds these rounds. Use the transaction links for that.";

export const CHAIN_NOTE =
  "This check read the close round, the round after it and the feed's phase through this site's network connection, at the latest block. It did not read the chain as it stood when the day settled.";

export const CHAIN_SKIPPED_TEXT = {
  noContract:
    "The chain check did not run: the network this site is configured for has no contract at this record's feed address.",
  unreachable: "The chain check did not run: this site's network connection did not answer.",
  expired:
    "The chain check did not run: the day expired without a close round, so there was no round to read from the feed.",
  belowLevel1:
    "The chain check did not run: the record did not pass every check on the record alone, so nothing was read from the feed.",
} as const;
export type ChainSkipped = keyof typeof CHAIN_SKIPPED_TEXT;

/** A chain run in which a feed read failed: the checks that needed it did not run (the notes say which). It says
 *  "part of" because the other reads of the same run may have succeeded. */
export const CHAIN_UNREAD_NOTE =
  "This browser could not read part of the Chainlink feed through this site's network connection, so the chain checks that needed those reads did not run. The level shown is what the record alone supports.";

export const CHAIN_VOID_NOTE =
  "Below level 3, corporate-action and oracle-pause voids are taken from the record, not recomputed.";

export function recomputeText(ok: boolean | null): string {
  if (ok === null) return "Not final yet";
  return `Outcome recomputed from the price: ${ok ? "matches" : "differs from"} the on-chain result`;
}

const LEVEL_CELL: Readonly<Record<Level, string>> = {
  0: "not checked",
  1: "rule-checked",
  2: "checked against the chain",
  3: "checked at the settlement block",
};

/** A status row's proof cell: the level's short name; a failure is said as such; a level without verifyOk is bare. */
export function proofCell(level: Level | null, ok: boolean | null): string {
  if (level === null) return "Not checked yet";
  if (ok === false) return `Level ${level}, checks did not pass`;
  if (ok === null) return `Level ${level}`;
  return `Level ${level}, ${LEVEL_CELL[level]}`;
}

export const RECOMPUTE_CELL = {
  match: "Matches the on-chain result",
  differ: "Differs from the on-chain result",
  none: "Not recomputed",
} as const;

/** A settlement row's recompute cell; null means not recomputed or the record is unverifiable. */
export function recomputeCell(matches: boolean | null): string {
  if (matches === null) return RECOMPUTE_CELL.none;
  return matches ? RECOMPUTE_CELL.match : RECOMPUTE_CELL.differ;
}

const VOID_TEXT: Readonly<Record<string, string>> = {
  NONE: "None",
  CONF_WIDE: "Confidence too wide (retired)",
  DIVERGENCE: "Chainlink divergence (retired)",
  TIE_ZONE: "Tie zone",
  CORP_ACTION: "Corporate action",
  ORACLE_PAUSED: "Oracle paused",
  NO_PRICE: "No price",
  NO_OPEN: "No opening price (retired)",
  BAD_PRICE: "Bad price",
  GUARDIAN: "Guardian void",
  STALE: "Stale feed",
};

/** A void reason name as words; an unknown name is shown as the API sent it. */
export function voidText(name: string | null): string {
  if (name === null) return "None";
  return VOID_TEXT[name.toUpperCase()] ?? name;
}

const AGG_MASK = (1n << 64n) - 1n;

/** A proxy round id with its phase and the aggregator's own round number (the id is phase << 64 | round). */
export function roundIdText(roundId: string, phase: number): string {
  const n = BigInt(roundId) & AGG_MASK;
  return `${roundId} (phase ${phase}, round ${n.toLocaleString("en-US")})`;
}

/** Seconds as "600 s (10 min)" or "81,877 s (22.7 h)". */
export function ageText(sec: number): string {
  const s = `${sec.toLocaleString("en-US")} s`;
  if (sec < 3_600) return `${s} (${Math.floor(sec / 60)} min)`;
  return `${s} (${(sec / 3_600).toFixed(1)} h)`;
}

/** What the record shows after the close round (spec §4.2): the next round, none yet, or the end of a phase. */
export function afterText(after: proof.AfterEvidence | null): string {
  if (after === null) return "Not in this record";
  if (after.kind === "next")
    return `Round ${after.roundId}, written ${etDateTime(after.updatedAt)}: after the bell`;
  if (after.kind === "latest")
    return "None yet: the close round was the feed's latest when the day settled";
  if (after.nextPhaseFirst === null)
    return "None in this phase: the feed moved to a new aggregator, which had written no round when the day settled";
  return `None in this phase: the feed moved to a new aggregator, whose earliest round, ${after.nextPhaseFirst.roundId}, was written ${etDateTime(after.nextPhaseFirst.updatedAt)}: after the bell`;
}

/** The guard values in the spec's order (§4.4), and the day's tie band. */
export function guardRows(g: proof.Guards | null, bandBps: number): [string, string][] {
  const band: [string, string] = [
    "Tie band",
    `±${(bandBps / 100).toFixed(2)}% of the settlement price`,
  ];
  if (g === null) return [["Guards", "Not in this record"], band];
  return [
    ["Corporate action", g.corpAction ? "Yes: the day is void" : "None"],
    [
      "Oracle paused",
      // Never read on a corporate-action day (core Guards): shown as not read, never as checked.
      g.oraclePaused === null
        ? "Not read: the oracle stops at the corporate action"
        : g.oraclePaused
          ? "Yes: the day is void"
          : "No",
    ],
    ["Answer usable", g.answerOk ? "Yes" : "No: zero, negative or above the int64 range"],
    ["Round age at the bell", `${ageText(g.ageSec)}; the limit is ${ageText(g.staleMaxSec)}`],
    [
      "Answer against the reference",
      `${g.jumpRatio} × ${price8ToUsd(BigInt(g.refPrice8))}; allowed from 0.5× to 2×`,
    ],
    band,
  ];
}

/** A market's tie zones, token terms: a settlement price inside one voids the market. */
export function tieZonesText(zones: readonly (readonly [string, string])[]): string {
  if (zones.length === 0) return "—";
  return zones
    .map(([lo, hi]) => `${price8ToUsd(BigInt(lo))} – ${price8ToUsd(BigInt(hi))}`)
    .join("; ");
}

export function finalKindText(kind: "settled" | "expired" | null): string {
  if (kind === "settled") return "settleClose, from the close round";
  if (kind === "expired") return "voidExpired: no round was settled within 2 hours of the bell";
  return "—";
}

/** The winning outcome in the contract's order (`outcomeLabels`): ABOVE [No, Yes], RANGE buckets by edge. */
export function winnerLabel(kind: Kind, edges8: readonly string[], winner: number): string {
  const e = edges8.map((x) => price8ToUsd(BigInt(x)));
  const name = outcomeName(kind, winner);
  if (kind === "ABOVE" && e[0] && (winner === 0 || winner === 1))
    return `${name}, ${winner === 1 ? "above" : "below"} ${e[0]}`;
  if (kind === "RANGE") {
    const bucket = outcomeLabels(
      kind,
      edges8.map((x) => BigInt(x)),
    )[winner];
    if (bucket !== undefined) return bucket;
  }
  return `Outcome ${winner + 1}`;
}

/** A void's per-outcome prices, labelled and in display order (Yes before No; Range ascending). */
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

export type CheckRun = {
  level: Level;
  ok: boolean;
  checks: [string, boolean][];
  notes: string[];
  recomputeOk: boolean | null;
  rpc: "none" | "current" | "archive";
  markets: { address: Address; matches: boolean | null }[];
};
export type BrowserCheck = {
  offline: CheckRun;
  chain: CheckRun | null;
  skipped: ChainSkipped | null;
};

/** Notes are shown as text: anything that still looks like a URL is blanked (core already uses safeErrorText). */
const noUrls = (n: string) => n.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>");

function runOf(bundle: Settlement, v: proof.BundleCheck): CheckRun {
  return {
    level: v.level,
    ok: v.ok,
    checks: Object.entries(v.checks),
    notes: v.notes.map(noUrls),
    recomputeOk: v.recomputeOk,
    rpc: v.rpc,
    markets: bundle.markets.map((m, i) => ({
      address: m.address,
      matches: v.markets[i]?.matches ?? null,
    })),
  };
}

/**
 * Level 1 on the record alone, then, given this site's client, level 2 through the configured RPC (spec C21). A
 * network with no contract at the record's feed, or no answer, skips the chain run and says why. The dynamic import
 * keeps the verifier in its own chunk.
 */
export async function checkInBrowser(
  bundle: Settlement,
  client: PublicClient | null,
): Promise<BrowserCheck> {
  const { proof } = await import("@closari/core");
  // The served bundle is core's Bundle plus the indexer's summary, which the verifier ignores.
  const offline = runOf(bundle, await proof.verifyBundle(bundle));
  if (!client) return { offline, chain: null, skipped: null };
  let code: string | undefined;
  try {
    code = await client.getCode({ address: bundle.clFeed });
  } catch {
    return { offline, chain: null, skipped: "unreachable" };
  }
  if (!code || code === "0x") return { offline, chain: null, skipped: "noContract" };
  const reader = proof.viemChainReader(client, false);
  const chain = runOf(bundle, await proof.verifyBundle(bundle, reader));
  // The verifier reads the feed only for a record that passes level 1 with a close round: otherwise nothing was read.
  if (chain.rpc === "none")
    return {
      offline,
      chain: null,
      skipped: bundle.close.finalKind === "expired" ? "expired" : "belowLevel1",
    };
  return { offline, chain, skipped: null };
}

const CHAIN_CHECKS = ["chain.round", "chain.after", "chain.phase"];

/** Every chain check ran: the close round, the round after it and the phase were read from the feed. */
export function chainChecksRan(run: CheckRun): boolean {
  return CHAIN_CHECKS.every((n) => run.checks.some(([k]) => k === n));
}

/** A chain check that ran and failed: a real finding, even when another read failed. */
function chainCheckFailed(run: CheckRun): boolean {
  return run.checks.some(([k, ok]) => k.startsWith("chain.") && !ok);
}

/** The note under a chain run: what was read, or that the feed could not be read (never a read that did not happen). */
export function chainNote(run: CheckRun): string {
  return chainChecksRan(run) ? CHAIN_NOTE : CHAIN_UNREAD_NOTE;
}

/**
 * The browser run to compare and to show per market: the chain run when its reads happened (or one of its checks
 * failed), else the run on the record alone. A chain run whose reads failed reached no further than level 1.
 */
export function browserRun(browser: BrowserCheck): CheckRun {
  const c = browser.chain;
  return c && (chainChecksRan(c) || chainCheckFailed(c)) ? c : browser.offline;
}

/**
 * Compares the API's verification with this browser's best run. A browser reaches level 1 offline and level 2
 * through its RPC, never level 3, so the API's level is compared only up to that reach.
 */
export function disagreement(server: Verification | null, browser: BrowserCheck): string | null {
  if (!server) return null;
  const b = browserRun(browser);
  const reach: Level = b.rpc === "none" ? 1 : 2;
  const expected = Math.min(server.level, reach);
  if (expected !== b.level)
    return `The API reported level ${server.level}; this browser reached level ${b.level}.`;
  if (server.recomputeOk !== b.recomputeOk)
    return "The API and this browser disagree on the recomputed outcome.";
  if (server.level <= reach && server.ok !== b.ok)
    return "The API and this browser disagree on whether every check passed.";
  return null;
}
