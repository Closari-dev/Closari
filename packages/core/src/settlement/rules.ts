// TypeScript reference of the Chainlink close rule, its guards, the tie band and the market outcome (Chainlink
// settlement spec §4, §6, §8). Exact bigint arithmetic, as SettlementOracle and MarketFactory.
import { type KindName, VoidReason, type VoidReasonName, voidReasonName } from "./enums.ts";

/** SettlementOracle.SETTLE_DELAY: settleClose needs block.timestamp > closeTs + SETTLE_DELAY, so the earliest valid
 *  second is closeTs + 301 (C31). */
export const SETTLE_DELAY = 300;
/** SettlementOracle.SETTLE_WINDOW, counted from closeTs: settleClose's last valid second is closeTs + 7,200. */
export const SETTLE_WINDOW = 7_200;
/** Constants.CL_STALE_MAX: the 24 h heartbeat plus 15 minutes (C8). */
export const CL_STALE_MAX = 87_300;
/** Constants.CA_AFTER: a scheduled multiplier change up to an hour after the bell voids the day. */
export const CA_AFTER = 3_600;
/** SettlementOracle.JUMP_FACTOR (C9) and MarketFactory's bound on the listing reference (C15). */
export const JUMP_FACTOR = 2n;
export const MIN_TIE_BAND_BPS = 25;
export const MAX_TIE_BAND_BPS = 200;
/** Scale guard of the listing reference: 20 to 1,000,000 ticks (spec §8). */
export const REF_MIN_TICKS = 20n;
export const REF_MAX_TICKS = 1_000_000n;
export const INT64_MAX = 2n ** 63n - 1n;
const AGG_MASK = (1n << 64n) - 1n;

/** A Chainlink round read through the proxy: roundId = (phase << 64) | aggregator round. */
export type Round = { roundId: bigint; answer: bigint; startedAt: number; updatedAt: number };
export type CloseResult = { price8: bigint; dayVoid: number };
export type Outcome = {
  state: "RESOLVED" | "VOIDED";
  winner: number | null;
  voidReason: VoidReasonName | null;
};
export type GuardInput = {
  corpAction: boolean;
  oraclePaused: boolean;
  answer: bigint;
  updatedAt: number;
  closeTs: number;
  refPrice8: bigint;
};

export const phaseOf = (roundId: bigint): bigint => roundId >> 64n;
export const aggRoundOf = (roundId: bigint): bigint => roundId & AGG_MASK;
export const roundIdOf = (phase: bigint, n: bigint): bigint => (phase << 64n) | n;
export const absDiff = (a: bigint, b: bigint): bigint => (a > b ? a - b : b - a);

/** §4.1: in the newest phase p ∈ {P, P − 1} holding any round with 0 < updatedAt ≤ C, the round with the largest
 *  updatedAt (the later round on a tie, as the contract's next-round check implies). Null when neither phase has one. */
export function closeRule(
  rounds: readonly Round[],
  closeTs: number,
  currentPhase: bigint,
): Round | null {
  for (const p of [currentPhase, currentPhase - 1n]) {
    if (p < 1n) break;
    let best: Round | null = null;
    for (const r of rounds) {
      if (phaseOf(r.roundId) !== p || r.updatedAt <= 0 || r.updatedAt > closeTs) continue;
      if (
        best === null ||
        r.updatedAt > best.updatedAt ||
        (r.updatedAt === best.updatedAt && r.roundId > best.roundId)
      )
        best = r;
    }
    if (best) return best;
  }
  return null;
}

/** §4.4 in order; the earliest failing check is the day void. */
export function closeGuards(i: GuardInput): number {
  if (i.corpAction) return VoidReason.CORP_ACTION;
  if (i.oraclePaused) return VoidReason.ORACLE_PAUSED;
  if (i.answer <= 0n || i.answer > INT64_MAX) return VoidReason.BAD_PRICE;
  if (i.closeTs - i.updatedAt > CL_STALE_MAX) return VoidReason.STALE;
  if (i.answer * JUMP_FACTOR < i.refPrice8 || i.answer > i.refPrice8 * JUMP_FACTOR)
    return VoidReason.BAD_PRICE;
  return VoidReason.NONE;
}

/** CloseResult.price8: the answer whenever it is positive and fits int64, void or not; else 0. */
export const storedPrice8 = (answer: bigint): bigint =>
  answer > 0n && answer <= INT64_MAX ? answer : 0n;

/** C12: |S − E| × 10,000 ≤ band × S, inclusive. */
export const tieZone = (s8: bigint, edge8: bigint, bandBps: number): boolean =>
  absDiff(s8, edge8) * 10_000n <= BigInt(bandBps) * s8;

/** The prices S that tie edge E: [ceil(E·10000 / (10000 + b)), floor(E·10000 / (10000 − b))]. */
export function tieZoneBounds(edge8: bigint, bandBps: number): [bigint, bigint] {
  const b = BigInt(bandBps);
  const num = edge8 * 10_000n;
  const up = 10_000n + b;
  return [(num + up - 1n) / up, num / (10_000n - b)];
}

const voided = (reason: number): Outcome => ({
  state: "VOIDED",
  winner: null,
  voidReason: voidReasonName(reason),
});

/** SettlementOracle._settle: the day void before anything else, then the band at every edge, then the number of edges below S. */
export function marketOutcome(
  kind: KindName,
  edges8: readonly bigint[],
  close: CloseResult,
  tieBandBps: number,
): Outcome {
  if (kind === "UPDOWN") throw new RangeError("UPDOWN is reserved: no market of that kind exists");
  if (close.dayVoid !== VoidReason.NONE) return voided(close.dayVoid);
  const s = close.price8;
  let w = 0;
  for (const e of edges8) {
    if (tieZone(s, e, tieBandBps)) return voided(VoidReason.TIE_ZONE);
    if (e < s) w += 1;
  }
  return { state: "RESOLVED", winner: w, voidReason: null };
}

/** C14 / skip reason 6: some inner bucket has (e[j+1] − e[j]) × 10,000 < 3 × band × e[j+1]. */
export function rangeBucketNarrow(edges8: readonly bigint[], bandBps: number): boolean {
  for (let j = 0; j + 1 < edges8.length; j++) {
    const lo = edges8[j] as bigint;
    const hi = edges8[j + 1] as bigint;
    if ((hi - lo) * 10_000n < 3n * BigInt(bandBps) * hi) return true;
  }
  return false;
}

/** The guards on a listing reference, in the factory's order: price, staleness, scale, then the previous close (§8,
 *  C15). The reference is always the feed's latest round at the listing. `prevClose8` is the close of the trading day
 *  directly before, null when that day was not listed or is void: it bounds the answer and is never the reference. */
export function listingReference(i: {
  answer: bigint;
  updatedAt: number;
  now: number;
  tickPrice8: bigint;
  prevClose8: bigint | null;
}): "BadReferencePrice" | "ReferenceStale" | null {
  if (i.answer <= 0n || i.answer > INT64_MAX) return "BadReferencePrice";
  if (i.updatedAt > i.now || i.now - i.updatedAt > CL_STALE_MAX) return "ReferenceStale";
  if (i.answer < REF_MIN_TICKS * i.tickPrice8 || i.answer > REF_MAX_TICKS * i.tickPrice8)
    return "BadReferencePrice";
  const c = i.prevClose8 ?? 0n;
  if (c > 0n && (i.answer * JUMP_FACTOR < c || i.answer > c * JUMP_FACTOR))
    return "BadReferencePrice";
  return null;
}
