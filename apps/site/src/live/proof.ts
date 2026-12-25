// The settlement page's record wording (Chainlink settlement spec §11.5, §11.8, C21) and the in-browser check on
// core's verifier: level 1 on the record alone, then level 2 through this site's RPC. Level 3 never runs here.
import { lMSRMarketAbi, type proof, settlement, units } from "@closari/core";
import type { Address, PublicClient } from "viem";
import type { Kind, Settlement, StatusSettlement, Verification } from "./api/types.ts";
import { etDateTime, price8ToUsd, wadToCents } from "./format.ts";
import { displayOrder, outcomeLabels, outcomeName } from "./markets.ts";

type Level = 0 | 1 | 2 | 3;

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
  behind:
    "The chain check did not run: this site's network connection is behind the block in which the day settled. Try again in a moment.",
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
  /** A market still trading has no result to compare with. */
  trading: "Not final yet",
  /** A void taken from the record: nothing was compared with the chain. */
  record: "The record's word, not read from the chain",
} as const;

/** The recompute line under a run's checks; null when none ran. A day without a settlement price has no outcome: what
 *  was recomputed is the void of every market. A mismatch can be the price, the day's void or an outcome, and the
 *  failed checks above the line say which. No match is claimed before a market is final, nor for a void that rests on
 *  a flag that nobody read. */
export function recomputeText(
  v: { flagsRead: boolean; recomputeOk: boolean | null },
  record: settlement.RecordView,
): string {
  if (v.recomputeOk === null) return RECOMPUTE_CELL.none;
  if (!v.recomputeOk) return "Recomputed price, void or outcome: differs from the on-chain result";
  if (!record.anyFinal) return "No market is final yet";
  const flag = settlement.unreadFlag({ flagsRead: v.flagsRead, dayVoid: record.dayVoid });
  if (flag)
    return `This record says that ${flag} voided the day, and every final market in it is void.`;
  const what =
    settlement.dayEnd(record) === "price"
      ? "Outcome recomputed from the price"
      : "Every market recomputed as void";
  return `${what}: matches the on-chain result`;
}

/** A market's cell: `ran` is false when nothing was recomputed; `matches` is null while the market still trades;
 *  `recorded` when its void was taken from the record. */
export function marketCell(ran: boolean, matches: boolean | null, recorded: boolean): string {
  if (!ran) return RECOMPUTE_CELL.none;
  if (matches === null) return RECOMPUTE_CELL.trading;
  return matches && recorded ? RECOMPUTE_CELL.record : recomputeCell(matches);
}

/** A status row's recompute cell. No match is claimed before every market is final, nor for a void that rests on a
 *  flag that nobody read; a difference is always said. */
export function statusRecomputeCell(
  s: Pick<StatusSettlement, "recomputeMatches" | "marketsFinal" | "flagsRead" | "dayVoid">,
): string {
  if (!s.recomputeMatches) return recomputeCell(s.recomputeMatches);
  if (!s.marketsFinal) return RECOMPUTE_CELL.trading;
  return settlement.unreadFlag(s) ? RECOMPUTE_CELL.record : RECOMPUTE_CELL.match;
}

/** Why the indexer could not build this day's record, or null for a whole one. Such a record has no close, no round
 *  and no markets (apps/indexer proofs/bundle.ts), so it is asked before any of them is read. */
export function incompleteReason(b: Settlement): string | null {
  const r = b as { incomplete?: unknown; reason?: unknown };
  if (r.incomplete !== true) return null;
  return typeof r.reason === "string" ? noUrls(r.reason) : "no reason was stored";
}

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

/** The share-price equivalent of a token-terms price, display only (C18). */
export function shareText(p8: bigint, wad: bigint): string {
  if (wad === 0n || p8 <= 0n) return "—";
  return `${price8ToUsd(units.shareEquivalent(p8, wad))} (${units.DISPLAY_ONLY})`;
}

/** The close's price rows. Only a day that settled at its round's price has a settlement price: on a day that a guard
 *  voided, the stored number is the price of the refused round (0 when the answer was not usable). */
export function priceRows(b: Pick<Settlement, "close" | "multiplierSnapshot">): [string, string][] {
  const p8 = BigInt(b.close.price8);
  const share: [string, string] = [
    "Share-price equivalent",
    shareText(p8, BigInt(b.multiplierSnapshot)),
  ];
  const price = "Settlement price, token terms";
  const end = settlement.dayEnd(b.close);
  if (end === "price") return [[price, price8ToUsd(p8)], share];
  if (end === "expired") return [[price, "None: the day expired"], share];
  return [
    [price, "None: a guard refused the round"],
    [
      "Price of the refused round, token terms",
      p8 > 0n ? price8ToUsd(p8) : "None: the answer is not a usable price",
    ],
    share,
  ];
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
        ? g.corpAction
          ? "Not read: the oracle stops at the corporate action"
          : "Unknown: the pause could not be read"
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
  flagsRead: boolean;
  notes: string[];
  recomputeOk: boolean | null;
  rpc: "none" | "current" | "archive";
  markets: { address: Address; matches: boolean | null }[];
};
export type BrowserCheck = {
  offline: CheckRun;
  chain: CheckRun | null;
  skipped: ChainSkipped | null;
  /** By lower-case market address: whether its void prices are its opening prices, for the reasons that pay those. A
   *  market that could not be read is missing. */
  openings: ReadonlyMap<string, boolean>;
};

/** Notes are shown as text: anything that still looks like a URL is blanked (core already uses safeErrorText). */
const noUrls = (n: string) => n.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>");

function runOf(bundle: Settlement, v: proof.BundleCheck): CheckRun {
  return {
    level: v.level,
    ok: v.ok,
    checks: Object.entries(v.checks),
    flagsRead: settlement.flagsRead(v.checks),
    notes: v.notes.map(noUrls),
    recomputeOk: v.recomputeOk,
    rpc: v.rpc,
    markets: bundle.markets.map((m, i) => ({
      address: m.address,
      matches: v.markets[i]?.matches ?? null,
    })),
  };
}

/** Why the verifier read nothing through a client that answered for the feed's code. */
const UNREAD: Readonly<Record<proof.ChainUnread, ChainSkipped>> = {
  noAnswer: "unreachable",
  behind: "behind",
};

/** The reasons that pay a market's opening prices (MarketSettlement.voidFinal). */
const PAYS_OPENING: ReadonlySet<string> = new Set(["TIE_ZONE", "CORP_ACTION"]);
export const paysOpening = (m: { state: string; voidReason: string | null }): boolean =>
  m.state === "VOIDED" && m.voidReason !== null && PAYS_OPENING.has(m.voidReason);

/** The record's void prices against the opening prices in each market's own settings on the chain. */
async function checkOpenings(
  bundle: Settlement,
  client: PublicClient,
): Promise<ReadonlyMap<string, boolean>> {
  const out = new Map<string, boolean>();
  await Promise.all(
    bundle.markets.filter(paysOpening).map(async (m) => {
      try {
        const { priorWad } = await client.readContract({
          address: m.address,
          abi: lMSRMarketAbi,
          functionName: "config",
        });
        const same =
          priorWad.length === m.voidPricesWad.length &&
          priorWad.every((p, i) => String(p) === m.voidPricesWad[i]);
        out.set(m.address.toLowerCase(), same);
      } catch {
        // not read: nothing is said about it
      }
    }),
  );
  return out;
}

/** The line under a void market's prices after the check in this browser. */
export function openingLine(same: boolean | undefined): string | null {
  if (same === undefined) return null;
  return same
    ? "These are the opening prices, read from the market on the chain."
    : "These are not the opening prices that the market on the chain has.";
}

/**
 * Level 1 on the record alone, then, given this site's client, level 2 through the configured RPC (spec C21). A
 * network with no contract at the record's feed, no answer, or a latest block before the settlement skips the chain run
 * and says why. The dynamic import keeps the verifier in its own chunk.
 */
export async function checkInBrowser(
  bundle: Settlement,
  client: PublicClient | null,
): Promise<BrowserCheck> {
  const { proof } = await import("@closari/core");
  // The served bundle is core's Bundle plus the indexer's summary, which the verifier ignores.
  const offline = runOf(bundle, await proof.verifyBundle(bundle));
  const openings = client ? await checkOpenings(bundle, client) : new Map<string, boolean>();
  if (!client) return { offline, chain: null, skipped: null, openings };
  let code: string | undefined;
  try {
    code = await client.getCode({ address: bundle.clFeed });
  } catch {
    return { offline, chain: null, skipped: "unreachable", openings };
  }
  if (!code || code === "0x") return { offline, chain: null, skipped: "noContract", openings };
  const reader = proof.viemChainReader(client, false);
  const v = await proof.verifyBundle(bundle, reader);
  // The verifier reads the feed only for a record that passes level 1 with a close round, through a network that has
  // the settlement block: otherwise nothing was read.
  if (v.chainUnread !== null)
    return { offline, chain: null, skipped: UNREAD[v.chainUnread], openings };
  if (v.rpc === "none")
    return {
      offline,
      chain: null,
      skipped: bundle.close.finalKind === "expired" ? "expired" : "belowLevel1",
      openings,
    };
  return { offline, chain: runOf(bundle, v), skipped: null, openings };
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

const DIFFERS: Readonly<Record<Exclude<settlement.VerificationDifference, "level">, string>> = {
  serverFailed: "The API reports a failed check that did not run in this browser.",
  recompute: "The API and this browser disagree on the recomputed outcome.",
  ok: "The API and this browser disagree on whether every check passed.",
};

/**
 * Compares the API's verification with this browser's best run. A browser reaches level 1 offline and level 2
 * through its RPC, never level 3, so the API's level is compared only up to that reach; a higher level here than on
 * the API agrees when both passed.
 */
export function disagreement(server: Verification | null, browser: BrowserCheck): string | null {
  if (!server) return null;
  const b = browserRun(browser);
  const d = settlement.verificationDifference(server, b, b.rpc === "none" ? 1 : 2);
  if (d === null) return null;
  if (d === "level")
    return `The API reported level ${server.level}; this browser reached level ${b.level}.`;
  return DIFFERS[d];
}
