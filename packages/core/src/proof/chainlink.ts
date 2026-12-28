// Chainlink round evidence (Chainlink settlement spec §11.4) and its verifier (§11.5, levels 0 to 3). Browser-safe:
// no Node API; levels 2 and 3 read the chain only through the injected ChainReader.
import type { Address, Hex } from "viem";
import { isoOf, sessionFor } from "../calendar/nyse.ts";
import { safeErrorText } from "../safe-error.ts";
import {
  type KindName,
  STATES,
  type StateName,
  VOID_REASONS,
  VoidReason,
  type VoidReasonName,
} from "../settlement/enums.ts";
import {
  aggRoundOf,
  CA_AFTER,
  CL_STALE_MAX,
  type CloseResult,
  closeGuards,
  INT64_MAX,
  MAX_TIE_BAND_BPS,
  MIN_TIE_BAND_BPS,
  marketOutcome,
  phaseOf,
  roundIdOf,
  storedPrice8,
  tieZoneBounds,
} from "../settlement/rules.ts";

export const VERIFIER_VERSION = "core-chainlink-4";

export type EvidenceRound = {
  roundId: string;
  phase: number;
  answer: string;
  startedAt: number;
  updatedAt: number;
  ageAtBellSec: number;
};
export type AfterEvidence =
  | { kind: "next"; roundId: string; updatedAt: number }
  | { kind: "latest" }
  | { kind: "phaseEnd"; nextPhaseFirst: { roundId: string; updatedAt: number } | null };
export type Guards = {
  corpAction: boolean;
  /** null on a corporate-action day: the oracle stops at the corporate-action guard and never reads the pause, so
   *  the record cannot say what it was (unverified at every level). */
  oraclePaused: boolean | null;
  answerOk: boolean;
  ageSec: number;
  staleMaxSec: number;
  jumpRatio: string;
  refPrice8: string;
};
export type CloseEvidence = {
  final: boolean;
  dayVoid: VoidReasonName;
  price8: string;
  finalKind: "settled" | "expired" | null;
  finalTx: Hex | null;
  finalBlock: number | null;
  settler: Address | null;
  round: EvidenceRound | null;
  after: AfterEvidence | null;
  latestRoundIdAtSettle: string | null;
  guards: Guards | null;
};
export type Recomputed = {
  state: "RESOLVED" | "VOIDED";
  winner: number | null;
  voidReason: VoidReasonName | null;
  matches: boolean | null;
};
export type BundleMarket = {
  address: Address;
  kind: KindName;
  edges8: string[];
  tieZones8: [string, string][];
  state: StateName;
  winner: number | null;
  voidReason: VoidReasonName | null;
  voidPricesWad: string[];
  settlePrice8: string | null;
  recomputed: Recomputed | null;
};
export type Verification = {
  level: 0 | 1 | 2 | 3;
  ok: boolean;
  checks: Record<string, boolean>;
  notes: string[];
  recomputeOk: boolean | null;
  verifier: string;
  rpc: "none" | "current" | "archive";
  verifiedAtBlock: number;
};
export type Bundle = {
  token: Address;
  ticker: string;
  dayId: number;
  date: string;
  clFeed: Address;
  /** DayInfo.createdTs: the listing time, the lower end of the corporate-action window. */
  createdTs: number;
  multiplierSnapshot: string;
  refPrice8: string;
  refRoundId: string;
  tieBandBps: number;
  closeTs: number;
  close: CloseEvidence;
  markets: BundleMarket[];
  verification: Verification | null;
};
export type RoundData = { roundId: bigint; answer: bigint; startedAt: number; updatedAt: number };
export type TokenState = {
  uiMultiplier: bigint;
  newUIMultiplier: bigint;
  effectiveAt: bigint;
  oraclePaused: boolean;
};
export type MarketOnChain = {
  token: Address;
  dayId: number;
  kind: KindName;
  edges8: bigint[];
  state: StateName;
  winner: number;
  voidReason: VoidReasonName;
};
/** Reads through the proxy (never the aggregator). `block` undefined = latest state.
 *
 *  Feed reads resolve to null only when the contract reverted (or returned no data): that is an answer, "absent", as
 *  the oracle's try/catch reads it. Every other failure (transport, rate limit, pruned state) must throw: the verifier
 *  then leaves the checks that needed the read unchecked, with a note, and never counts the round as absent. */
export type ChainReader = {
  archive: boolean;
  getRoundData(feed: Address, roundId: bigint, block?: bigint): Promise<RoundData | null>;
  latestRoundData(feed: Address, block?: bigint): Promise<RoundData | null>;
  /** Throws when the state cannot be read. */
  tokenState(token: Address, block: bigint): Promise<TokenState>;
  /** What the market contract says of itself. Null when nothing that answers like a market stands there. A reader without it
   *  leaves the markets of the record unread, and a note says so. */
  marketState?(market: Address, block: bigint): Promise<MarketOnChain | null>;
  /** The latest block, read now (never a cached one): it decides whether the chain checks run. */
  blockNumber(): Promise<bigint>;
};
/** Why nothing was read through a reader for a record that passes level 1: its RPC did not answer for the latest
 *  block, or that block is before the settlement block. */
export type ChainUnread = "noAnswer" | "behind";
export type BundleCheck = Verification & {
  close: CloseResult;
  markets: Recomputed[];
  /** Null when the chain checks ran, without a reader, and for a record with nothing to read from the chain. */
  chainUnread: ChainUnread | null;
};

const LEVEL1 = [
  "close.round",
  "close.after",
  "close.phase",
  "close.guards",
  "close.price8",
  "close.recompute",
  "markets.tieZones",
  "markets.recompute",
  "markets.settlePrice",
];
const EXPIRED = ["close.expired", "close.recompute", "markets.recompute", "markets.settlePrice"];
const LEVEL2 = ["chain.round", "chain.after", "chain.phase"];
const LEVEL3 = ["archive.latest", "archive.token"];

const UINT = /^\d+$/;
const INT = /^-?\d+$/;
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const RATIO = /^-?\d+\.\d{4}$/;
const isInt = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n);

/** answer / refPrice8 with 4 decimals, toward zero (guards.jumpRatio; display only). */
export function jumpRatio(answer: bigint, refPrice8: bigint): string {
  if (refPrice8 <= 0n) return "0.0000";
  const q = (answer * 10_000n) / refPrice8;
  const a = q < 0n ? -q : q;
  return `${q < 0n ? "-" : ""}${a / 10_000n}.${(a % 10_000n).toString().padStart(4, "0")}`;
}

/** Everything that makes a bundle unreadable for the verifier. Empty when it is well formed. */
export function bundleProblems(b: Bundle): string[] {
  const out: string[] = [];
  const want = (ok: unknown, what: string) => {
    if (!ok) out.push(what);
  };
  try {
    want(ADDR.test(b.token), "token is not an address");
    want(ADDR.test(b.clFeed), "clFeed is not an address");
    want(isInt(b.dayId) && b.dayId > 0, "dayId is not a day number");
    let iso = "";
    try {
      iso = isoOf(b.dayId);
    } catch {
      iso = "";
    }
    want(b.date === iso, "date does not match dayId");
    let close = 0;
    try {
      close = sessionFor(b.date)?.closeTs ?? 0;
    } catch {
      close = 0;
    }
    want(close !== 0 && close === b.closeTs, "closeTs is not the session close of date");
    want(isInt(b.createdTs) && b.createdTs > 0 && b.createdTs < b.closeTs, "createdTs");
    want(
      isInt(b.tieBandBps) && b.tieBandBps >= MIN_TIE_BAND_BPS && b.tieBandBps <= MAX_TIE_BAND_BPS,
      "tieBandBps is outside [25, 200]",
    );
    want(UINT.test(b.refPrice8) && BigInt(b.refPrice8) > 0n, "refPrice8");
    want(UINT.test(b.refRoundId), "refRoundId");
    want(
      UINT.test(b.multiplierSnapshot) && BigInt(b.multiplierSnapshot) > 0n,
      "multiplierSnapshot",
    );
    const c = b.close;
    want(c.final === true, "the close is not final");
    want((VOID_REASONS as readonly string[]).includes(c.dayVoid), "close.dayVoid");
    want(INT.test(c.price8), "close.price8");
    want(c.finalKind === "settled" || c.finalKind === "expired", "close.finalKind");
    want(c.finalBlock === null || (isInt(c.finalBlock) && c.finalBlock >= 0), "close.finalBlock");
    if (c.round)
      want(
        UINT.test(c.round.roundId) &&
          INT.test(c.round.answer) &&
          isInt(c.round.phase) &&
          isInt(c.round.startedAt) &&
          isInt(c.round.updatedAt) &&
          isInt(c.round.ageAtBellSec),
        "close.round fields",
      );
    if (c.after?.kind === "next")
      want(UINT.test(c.after.roundId) && isInt(c.after.updatedAt), "close.after fields");
    if (c.after?.kind === "phaseEnd" && c.after.nextPhaseFirst)
      want(
        UINT.test(c.after.nextPhaseFirst.roundId) && isInt(c.after.nextPhaseFirst.updatedAt),
        "close.after fields",
      );
    if (c.latestRoundIdAtSettle !== null)
      want(UINT.test(c.latestRoundIdAtSettle), "close.latestRoundIdAtSettle");
    if (c.guards)
      want(
        typeof c.guards.corpAction === "boolean" &&
          (typeof c.guards.oraclePaused === "boolean" ||
            (c.guards.oraclePaused === null && c.guards.corpAction)) &&
          isInt(c.guards.ageSec) &&
          isInt(c.guards.staleMaxSec) &&
          UINT.test(c.guards.refPrice8) &&
          RATIO.test(c.guards.jumpRatio),
        "close.guards fields",
      );
    want(Array.isArray(b.markets), "markets");
    // MarketFactory.listDay reverts NoMarketsOpened: a day without a market is an incomplete record, and every market
    // check passes on an empty list.
    want(b.markets.length > 0, "the record lists no market, and a listed day always has one");
    b.markets.forEach((m, i) => {
      const at = `markets[${i}]`;
      want(ADDR.test(m.address), `${at}.address`);
      want(m.kind === "ABOVE" || m.kind === "RANGE", `${at}.kind is not ABOVE or RANGE`);
      want((STATES as readonly string[]).includes(m.state), `${at}.state`);
      want(m.edges8.length > 0 && m.edges8.every((e) => UINT.test(e)), `${at}.edges8`);
      want(m.kind !== "ABOVE" || m.edges8.length === 1, `${at}: an ABOVE market has one edge`);
      want(
        m.tieZones8.length === m.edges8.length &&
          m.tieZones8.every((z) => UINT.test(z[0]) && UINT.test(z[1])),
        `${at}.tieZones8`,
      );
      want(
        m.voidReason === null || (VOID_REASONS as readonly string[]).includes(m.voidReason),
        `${at}.voidReason`,
      );
      want(m.winner === null || isInt(m.winner), `${at}.winner`);
      want(m.settlePrice8 === null || INT.test(m.settlePrice8), `${at}.settlePrice8`);
    });
  } catch (e) {
    out.push(`unreadable bundle: ${e instanceof Error ? e.message : String(e)}`);
  }
  return out;
}

function failed(notes: string[]): BundleCheck {
  return {
    level: 0,
    ok: false,
    checks: { "bundle.shape": false },
    notes,
    recomputeOk: null,
    verifier: VERIFIER_VERSION,
    rpc: "none",
    verifiedAtBlock: 0,
    close: { price8: 0n, dayVoid: VoidReason.NONE },
    markets: [],
    chainUnread: null,
  };
}

const MARKETS_NOTE =
  "The market list and the markets' on-chain states come from this record; they were not read from the chain.";
const LIST_NOTE =
  "The market list comes from this record. Each market's strikes and result were compared with its own contract.";
const FLAGS_NOTE =
  "The corporate-action and pause flags come from this record; only level 3 reads them from the chain.";
const PHASE_END_NOTE =
  "This record does not show whether the old phase had a later round before the bell; level 2 reads that from the feed.";

/** Never throws: a malformed bundle or a failing reader gives a lower level with notes. */
export async function verifyBundle(b: Bundle, reader?: ChainReader): Promise<BundleCheck> {
  try {
    return await verifyWellFormed(b, reader);
  } catch (e) {
    // Notes are stored and shown: an RPC error's text can carry the endpoint URL, so URLs are blanked.
    const text = e instanceof Error ? e.message : String(e);
    return failed([`verifier error: ${text.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")}`]);
  }
}

async function verifyWellFormed(b: Bundle, reader?: ChainReader): Promise<BundleCheck> {
  const problems = bundleProblems(b);
  if (problems.length) return failed(problems);
  const checks: Record<string, boolean> = { "bundle.shape": true };
  const notes: string[] = [];
  const c = b.close;
  let close: CloseResult;
  let kind: "expired" | "event" | "evidence";
  if (c.finalKind === "expired") {
    kind = "expired";
    const none = c.dayVoid === "NO_PRICE" && BigInt(c.price8) === 0n;
    checks["close.expired"] = none && c.round === null;
    checks["close.recompute"] = none;
    close = { price8: 0n, dayVoid: VoidReason.NO_PRICE };
  } else if (!c.round || !c.after || !c.guards || c.latestRoundIdAtSettle === null) {
    kind = "event";
    close = { price8: BigInt(c.price8), dayVoid: VoidReason[c.dayVoid] };
    // A settled day always has a close round, the evidence after it, guards and a latest round (spec §4.2): a record
    // without them (the round or the round after it reads back absent or unwritten) fails those checks; it is never
    // a clean level 0.
    if (!c.round) checks["close.round"] = false;
    if (!c.after) checks["close.after"] = false;
    if (!c.guards) checks["close.guards"] = false;
    if (c.latestRoundIdAtSettle === null) checks["close.phase"] = false;
    notes.push(
      "No round evidence in this record: outcomes were recomputed from the settlement event only, and the missing evidence counts as a failed check.",
    );
  } else {
    kind = "evidence";
    close = ruleChecks(b, c.round, c.after, c.guards, c.latestRoundIdAtSettle, checks);
    checks["markets.tieZones"] = b.markets.every((m) =>
      m.edges8.every((e, j) => {
        const [lo, hi] = tieZoneBounds(BigInt(e), b.tieBandBps);
        const z = m.tieZones8[j];
        return z !== undefined && z[0] === lo.toString() && z[1] === hi.toString();
      }),
    );
  }
  const markets = recomputeMarkets(b, close, notes);
  checks["markets.recompute"] = markets.every((m) => m.matches !== false);
  // Each market's on-chain settle price (Resolved.settlePrice8) is the day's close: the oracle passes it through.
  checks["markets.settlePrice"] = b.markets.every(
    (m) => m.settlePrice8 === null || BigInt(m.settlePrice8) === BigInt(c.price8),
  );
  if (c.guards?.corpAction)
    notes.push(
      "On a corporate-action day the oracle does not read the pause flag: guards.oraclePaused was not checked.",
    );

  const all = (names: string[]) => names.every((n) => checks[n] === true);
  let level: 0 | 1 | 2 | 3 = 0;
  let rpc: Verification["rpc"] = "none";
  let verifiedAtBlock = 0;
  let chainUnread: ChainUnread | null = null;
  if (kind === "expired") {
    level = all(EXPIRED) ? 1 : 0;
    if (reader) notes.push("An expired day has no round, so nothing was read from the chain.");
  }
  if (kind === "evidence" && all(LEVEL1)) {
    level = 1;
    const head = reader ? await headFor(reader, c.finalBlock, notes) : null;
    if (typeof head === "string") chainUnread = head;
    else if (reader && head !== null) {
      rpc = "current";
      verifiedAtBlock = Number(head);
      await chainChecks(b, reader, head, checks, notes);
      await marketChecks(b, reader, head, checks, notes);
      if (all(LEVEL2) && checks["chain.markets"] !== false) {
        level = 2;
        if (reader.archive && c.finalBlock !== null) {
          rpc = "archive";
          await archiveChecks(b, reader, checks, notes);
          if (all(LEVEL3)) level = 3;
        }
      }
    }
    if (c.after?.kind === "phaseEnd" && checks["chain.after"] === undefined)
      notes.push(PHASE_END_NOTE);
  }
  // Levels 1 and 2 follow the record's corporate-action and pause flags; an expired day has none.
  if (kind !== "expired" && checks["archive.token"] === undefined) notes.push(FLAGS_NOTE);
  notes.push(checks["chain.markets"] === undefined ? MARKETS_NOTE : LIST_NOTE);
  return {
    level,
    ok: Object.values(checks).every(Boolean),
    checks,
    notes,
    // Level 3 recomputes the corporate-action and pause voids from the token's state: a definite disagreement there
    // (never a failed read, which leaves the check unset) is a recompute mismatch too.
    recomputeOk:
      (checks["close.recompute"] ?? true) &&
      checks["markets.recompute"] === true &&
      checks["markets.settlePrice"] === true &&
      checks["archive.token"] !== false &&
      checks["chain.markets"] !== false,
    verifier: VERIFIER_VERSION,
    rpc,
    verifiedAtBlock,
    close,
    markets,
    chainUnread,
  };
}

/** The reader's latest block, read once before the chain checks, or why that chain cannot show this settlement. A node
 *  that lags answers zeros for the rounds it has not seen, which would read as a false record: that is the reader's
 *  shortfall, so the chain checks do not run and the result stays that of the record alone. */
async function headFor(
  reader: ChainReader,
  finalBlock: number | null,
  notes: string[],
): Promise<bigint | ChainUnread> {
  let head: bigint;
  try {
    head = await reader.blockNumber();
  } catch (e) {
    notes.push(
      `The RPC did not answer for its latest block (${safeErrorText(e)}), so the chain checks were not run.`,
    );
    return "noAnswer";
  }
  if (finalBlock !== null && head < BigInt(finalBlock)) {
    notes.push(
      `The RPC is behind the settlement block: its latest block is ${head}, and the day settled in block ${finalBlock}. The chain checks were not run.`,
    );
    return "behind";
  }
  return head;
}

/** §4.1 to §4.4 on the record alone. */
function ruleChecks(
  b: Bundle,
  r: EvidenceRound,
  after: AfterEvidence,
  g: Guards,
  latestId: string,
  checks: Record<string, boolean>,
): CloseResult {
  const C = b.closeTs;
  const rid = BigInt(r.roundId);
  const latest = BigInt(latestId);
  const answer = BigInt(r.answer);
  const P = phaseOf(latest);
  checks["close.round"] =
    phaseOf(rid) >= 1n &&
    aggRoundOf(rid) >= 1n &&
    BigInt(r.phase) === phaseOf(rid) &&
    r.updatedAt > 0 &&
    r.updatedAt <= C &&
    r.ageAtBellSec === C - r.updatedAt;
  if (after.kind === "next") {
    const next = BigInt(after.roundId);
    checks["close.after"] = next === rid + 1n && after.updatedAt > C;
    checks["close.phase"] = phaseOf(rid) === P && next <= latest;
  } else if (after.kind === "latest") {
    checks["close.after"] = latest === rid;
    checks["close.phase"] = phaseOf(rid) === P;
  } else {
    const f = after.nextPhaseFirst;
    checks["close.after"] =
      f === null
        ? aggRoundOf(latest) === 0n
        : BigInt(f.roundId) === roundIdOf(P, 1n) && f.updatedAt > C;
    checks["close.phase"] = P >= 2n && phaseOf(rid) === P - 1n;
  }
  const ref = BigInt(b.refPrice8);
  const dayVoid = closeGuards({
    corpAction: g.corpAction,
    // Never read on a corporate-action day (bundleProblems allows null only then).
    oraclePaused: g.oraclePaused ?? false,
    answer,
    updatedAt: r.updatedAt,
    closeTs: C,
    refPrice8: ref,
  });
  checks["close.guards"] =
    g.answerOk === (answer > 0n && answer <= INT64_MAX) &&
    g.ageSec === C - r.updatedAt &&
    g.staleMaxSec === CL_STALE_MAX &&
    g.refPrice8 === b.refPrice8 &&
    g.jumpRatio === jumpRatio(answer, ref);
  const price8 = storedPrice8(answer);
  checks["close.price8"] = BigInt(b.close.price8) === price8;
  checks["close.recompute"] =
    VoidReason[b.close.dayVoid] === dayVoid && BigInt(b.close.price8) === price8;
  return { price8, dayVoid };
}

function recomputeMarkets(b: Bundle, close: CloseResult, notes: string[]): Recomputed[] {
  let guardian = false;
  const out = b.markets.map((m): Recomputed => {
    if (m.voidReason === "GUARDIAN") {
      guardian = true;
      return {
        state: "VOIDED",
        winner: null,
        voidReason: "GUARDIAN",
        matches: m.state === "VOIDED",
      };
    }
    const o = marketOutcome(m.kind, m.edges8.map(BigInt), close, b.tieBandBps);
    const matches =
      m.state === "TRADING"
        ? null
        : o.state === m.state && o.winner === m.winner && o.voidReason === m.voidReason;
    return { ...o, matches };
  });
  if (guardian) notes.push("Guardian voids are taken from this record, not recomputed.");
  return out;
}

/** A read's result: the data, null for a revert (absent), or undefined when the read itself failed (unchecked). */
type Got<T> = T | null | undefined;

async function attempt<T>(
  notes: string[],
  what: string,
  f: () => Promise<T | null>,
): Promise<Got<T>> {
  try {
    return await f();
  } catch (e) {
    notes.push(
      `${what} could not be read (${safeErrorText(e)}); the checks that need it were not run.`,
    );
    return undefined;
  }
}

/** The pause before a read is tried once more. Behind a load balancer the node that answers can be a few blocks behind
 *  the one that gave the head, and catches up in this time. */
const AGAIN_MS = 300;

/** Level 2: rounds never change once written, so current state shows the same round and its successor. Every read is
 *  made at `head`, one state for the whole verification: a node that has not reached that block fails instead of
 *  answering that it knows no such round. Every round a sound record names was there at the settlement, so one that is
 *  absent at `head` is a failed check. The phases come from the record (the round id and latestRoundIdAtSettle), never
 *  from today's phaseId: an aggregator switch after settlement changes nothing here. A check whose read failed stays
 *  unset, so the level stops at 1. */
async function chainChecks(
  b: Bundle,
  reader: ChainReader,
  head: bigint,
  checks: Record<string, boolean>,
  notes: string[],
): Promise<void> {
  const c = b.close;
  const r = c.round as EvidenceRound;
  const after = c.after as AfterEvidence;
  const C = b.closeTs;
  const rid = BigInt(r.roundId);
  const twice = async <T>(f: () => Promise<T>): Promise<T> => {
    try {
      return await f();
    } catch {
      await new Promise((r) => setTimeout(r, AGAIN_MS));
      return f();
    }
  };
  const read = (id: bigint) =>
    attempt(notes, `Round ${id}`, () => twice(() => reader.getRoundData(b.clFeed, id, head)));
  const got = await read(rid);
  if (got !== undefined)
    checks["chain.round"] =
      got !== null &&
      got.answer === BigInt(r.answer) &&
      got.startedAt === r.startedAt &&
      got.updatedAt === r.updatedAt;
  const next = await read(rid + 1n);
  if (next !== undefined)
    // SettlementOracle._closeRound: the next round of the round's phase is absent (zeros, or a revert in an old
    // phase) or written after the bell. An old aggregator may keep writing after a switch; that is allowed.
    checks["chain.after"] =
      after.kind === "next"
        ? next !== null && next.updatedAt === after.updatedAt && next.updatedAt > C
        : next === null || next.updatedAt === 0 || next.updatedAt > C;
  if (after.kind === "phaseEnd") {
    const P = phaseOf(BigInt(c.latestRoundIdAtSettle as string));
    const opening = await read(roundIdOf(P, 1n));
    const f = after.nextPhaseFirst;
    if (opening !== undefined)
      checks["chain.phase"] =
        f === null
          ? opening === null || opening.updatedAt === 0 || opening.updatedAt > C
          : opening !== null && opening.updatedAt === f.updatedAt;
  } else {
    const now = await attempt(notes, "The feed's latest round", () =>
      twice(() => reader.latestRoundData(b.clFeed, head)),
    );
    if (now !== undefined)
      checks["chain.phase"] = now !== null && phaseOf(now.roundId) >= phaseOf(rid);
  }
}

/** The record's markets against their own contracts, at `head`: a strike never changes, nor does a result once it is there. A
 *  market that still trades in the record has only its strikes compared. The check is no level's own: where it could not be made
 *  the level stays, and a note says that the markets come from the record; where it fails, the level stops at 1. */
async function marketChecks(
  b: Bundle,
  reader: ChainReader,
  head: bigint,
  checks: Record<string, boolean>,
  notes: string[],
): Promise<void> {
  const ask = reader.marketState?.bind(reader);
  if (!ask || b.markets.length === 0) return;
  const same = (m: BundleMarket, on: MarketOnChain): boolean =>
    on.token.toLowerCase() === b.token.toLowerCase() &&
    on.dayId === b.dayId &&
    on.kind === m.kind &&
    on.edges8.join() === m.edges8.join() &&
    (m.state === "TRADING" ||
      (on.state === m.state &&
        (m.state === "RESOLVED" ? on.winner === m.winner : on.voidReason === m.voidReason)));
  const got = await Promise.all(
    b.markets.map((m) => attempt(notes, `The market ${m.address}`, () => ask(m.address, head))),
  );
  const answers = got.map((on, i) => (on ? same(b.markets[i] as BundleMarket, on) : on));
  if (answers.some((a) => a === false || a === null)) checks["chain.markets"] = false;
  else if (answers.every((a) => a === true)) checks["chain.markets"] = true;
}

const SAME_BLOCK =
  "changed within the settlement block; whether before or after the settlement transaction cannot be told, so it was not checked.";
/** The note each level-3 check gets when the settlement block itself explains a difference (the check stays unset). */
const SAME_BLOCK_NOTE: Readonly<Record<string, string>> = {
  "archive.latest": `The feed's latest round ${SAME_BLOCK}`,
  "archive.token": `The token's state ${SAME_BLOCK}`,
};

/** True when a result stopped at level 2 under an archive reader only because of same-block notes: every level-3
 *  check left unset carries its note, and nothing failed. That depends on chain history alone, so verifying the record
 *  again gives the same level (a failed read, by contrast, is a different note and may pass next time). */
export function sameBlockShortfall(
  v: Pick<Verification, "level" | "ok" | "rpc" | "checks" | "notes">,
): boolean {
  if (v.level !== 2 || !v.ok || v.rpc !== "archive") return false;
  const unset = LEVEL3.filter((n) => v.checks[n] === undefined);
  return unset.length > 0 && unset.every((n) => v.notes.includes(SAME_BLOCK_NOTE[n] as string));
}

/** Level 3: the oracle's view at the settlement block, and the corporate-action and pause voids recomputed. An archive
 *  read gives the state at the end of that block: a difference that the block itself explains (the state one block
 *  earlier agrees with the record) is a note and leaves the check unset; any other difference fails. */
async function archiveChecks(
  b: Bundle,
  reader: ChainReader,
  checks: Record<string, boolean>,
  notes: string[],
): Promise<void> {
  const c = b.close;
  const g = c.guards as Guards;
  const block = BigInt(c.finalBlock as number);
  const before = block > 0n ? block - 1n : null;
  const stored = BigInt(c.latestRoundIdAtSettle as string);

  const latestAt = (n: bigint) =>
    attempt(notes, `The feed at block ${n}`, () => reader.latestRoundData(b.clFeed, n));
  const latest = await latestAt(block);
  if (latest === null) checks["archive.latest"] = false;
  else if (latest !== undefined) {
    if (latest.roundId === stored) checks["archive.latest"] = true;
    // The proxy's phase cannot change between the settlement and the end of its block without an aggregator switch
    // in that block, which the record cannot account for: a failure, never a note.
    else if (phaseOf(latest.roundId) !== phaseOf(stored)) checks["archive.latest"] = false;
    else if (latest.roundId > stored && before !== null) {
      // A round written in the settlement block after the settling transaction: one block earlier the feed's latest
      // round is at or before the stored one.
      const prev = await latestAt(before);
      if (prev === null) checks["archive.latest"] = false;
      else if (prev !== undefined) {
        if (prev.roundId <= stored) notes.push(SAME_BLOCK_NOTE["archive.latest"] as string);
        else checks["archive.latest"] = false;
      }
    } else checks["archive.latest"] = false;
  }

  const snap = BigInt(b.multiplierSnapshot);
  const agrees = (t: TokenState): boolean => {
    const scheduled =
      t.newUIMultiplier !== snap &&
      t.effectiveAt >= BigInt(b.createdTs) &&
      t.effectiveAt <= BigInt(b.closeTs + CA_AFTER);
    const corp = t.uiMultiplier !== snap || scheduled;
    // The oracle reads the pause only when there is no corporate action.
    return corp === g.corpAction && (corp || t.oraclePaused === g.oraclePaused);
  };
  const tokenAt = (n: bigint) =>
    attempt(notes, `The token's state at block ${n}`, () => reader.tokenState(b.token, n));
  const t = await tokenAt(block);
  if (t === undefined || t === null) return;
  if (agrees(t)) {
    checks["archive.token"] = true;
    return;
  }
  if (before === null) {
    checks["archive.token"] = false;
    return;
  }
  const prev = await tokenAt(before);
  if (prev === undefined || prev === null) return;
  if (agrees(prev)) notes.push(SAME_BLOCK_NOTE["archive.token"] as string);
  else checks["archive.token"] = false;
}
