// TypeScript reference of SettlementOracle's close, open and settle rules (M3 spec §9, contract at M4).
import { type KindName, VoidReason, type VoidReasonName, voidReasonName } from "./enums.ts";
import { to8, toTokenTerms, toTokenTermsConf } from "./price-math.ts";

export const CONF_MAX_BPS = 50n;
export const CL_DIVERGE_BPS = 100n;
export const CL_FRESH = 900;
export const SETTLE_WINDOW = 7_200;
export const IMPROVE_WINDOW = 1_800;
export const OPEN_WINDOW = 7_200;

export type Side = "close" | "open";

/** Tier width in seconds: A 0, B 5, C 60. */
export function tierWidth(tier: number): number {
  if (tier === 3) return 0;
  if (tier === 2) return 5;
  if (tier === 1) return 60;
  throw new RangeError(`tier ${tier} is not A, B or C`);
}

/** The publish-time window a tier accepts: close [closeTs − w, closeTs], open [openTs, openTs + w]. */
export function tierWindow(side: Side, anchor: number, tier: number): { lo: number; hi: number } {
  const w = tierWidth(tier);
  return side === "close" ? { lo: anchor - w, hi: anchor } : { lo: anchor, hi: anchor + w };
}

export const absDiff = (a: bigint, b: bigint): bigint => (a > b ? a - b : b - a);

/** Checks on the share-terms price: BAD_PRICE when not positive, CONF_WIDE when conf/price > 0.5%. */
export function priceVoid(p8: bigint, c8: bigint): number {
  if (p8 <= 0n) return VoidReason.BAD_PRICE;
  if (c8 * 10_000n > p8 * CONF_MAX_BPS) return VoidReason.CONF_WIDE;
  return VoidReason.NONE;
}

/** A fresh Chainlink answer more than 1% from the token-terms price. */
export function diverges(cl8: bigint, p: bigint): boolean {
  return p > 0n && absDiff(cl8, p) * 10_000n > p * CL_DIVERGE_BPS;
}

export type CloseResult = { price8: bigint; conf8: bigint; dayVoid: number };
/** `final` is the open's state after the in-transaction `_syncOpen` that `settleMarkets` performs: an `OpenFinal` in the
 *  same transaction as the settle counts as final. */
export type OpenResult = { final: boolean; dayVoid: number; price8: bigint; conf8: bigint };
export type Outcome = {
  state: "RESOLVED" | "VOIDED";
  winner: number | null;
  voidReason: VoidReasonName | null;
};

const FROM_CHAIN: ReadonlySet<number> = new Set([VoidReason.CORP_ACTION, VoidReason.ORACLE_PAUSED]);

/** The close the oracle stores from the decisive update. Corporate-action and oraclePaused voids are not
 *  recomputable from the update and are taken from the chain's DayFinal (spec D25). */
export function closeFromUpdate(i: {
  update: { price: bigint; conf: bigint; expo: number } | null;
  wad: bigint;
  crossCheck: { fresh: boolean; answer8: bigint } | null;
  chainDayVoid: number;
}): CloseResult {
  if (!i.update) return { price8: 0n, conf8: 0n, dayVoid: VoidReason.NO_PRICE };
  const { price8: p8, conf8: c8 } = to8(i.update.price, i.update.conf, i.update.expo);
  let v = priceVoid(p8, c8);
  const p = toTokenTerms(p8, i.wad);
  const c = toTokenTermsConf(c8, i.wad);
  if (
    v === VoidReason.NONE &&
    i.crossCheck?.fresh &&
    i.crossCheck.answer8 > 0n &&
    diverges(i.crossCheck.answer8, p)
  )
    v = VoidReason.DIVERGENCE;
  if (FROM_CHAIN.has(i.chainDayVoid)) v = i.chainDayVoid;
  return { price8: p, conf8: c, dayVoid: v };
}

/** Level 0 (no update bytes): the event's token-terms price with the chain's day void. */
export function closeFromEvent(price8: bigint, conf8: bigint, chainDayVoid: number): CloseResult {
  return { price8, conf8, dayVoid: chainDayVoid };
}

const voided = (reason: number): Outcome => ({
  state: "VOIDED",
  winner: null,
  voidReason: voidReasonName(reason),
});

/** SettlementOracle._settle: day void first, then UPDOWN against the open, else the edges. */
export function marketOutcome(
  kind: KindName,
  edges8: readonly bigint[],
  close: CloseResult,
  open: OpenResult | null,
): Outcome {
  if (close.dayVoid !== VoidReason.NONE) return voided(close.dayVoid);
  const s = close.price8;
  if (kind === "UPDOWN") {
    if (!open?.final || open.dayVoid !== VoidReason.NONE) return voided(VoidReason.NO_OPEN);
    if (absDiff(s, open.price8) <= close.conf8 + open.conf8) return voided(VoidReason.TIE_ZONE);
    return { state: "RESOLVED", winner: s > open.price8 ? 1 : 0, voidReason: null };
  }
  let w = 0;
  for (const e of edges8) {
    if (absDiff(s, e) <= close.conf8) return voided(VoidReason.TIE_ZONE);
    if (e < s) w += 1;
  }
  return { state: "RESOLVED", winner: w, voidReason: null };
}
