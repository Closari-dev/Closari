import {
  type Hex,
  type PriceUpdate,
  type Side,
  Tier,
  type TierValue,
  type UpdateFetcher,
} from "./types.ts";

/** The oracle's tier windows (M3 spec §9.3–§9.4). Close: A [c, c], B [c − 5, c], C [c − 60, c]. Open: A [o, o],
 *  B [o, o + 5], C [o, o + 60]. */
export function tierWindow(
  side: Side,
  anchor: number,
  tier: TierValue,
): { lo: number; hi: number } {
  const width = tier === Tier.A ? 0 : tier === Tier.B ? 5 : 60;
  return side === "close" ? { lo: anchor - width, hi: anchor } : { lo: anchor, hi: anchor + width };
}

/** True when `u` is the update parsePriceFeedUpdatesUnique accepts for [lo, hi]: the first one at or after lo. */
export function fitsWindow(u: PriceUpdate, w: { lo: number; hi: number }): boolean {
  return u.publishTime >= w.lo && u.publishTime <= w.hi && u.prevPublishTime < w.lo;
}

/** The best tier from A down to `minTier` whose window holds a valid update (Backend §4.2), or null. One fetch per
 *  distinct window start. */
export async function selectTier(
  f: UpdateFetcher,
  feedId: Hex,
  side: Side,
  anchor: number,
  minTier: TierValue = Tier.C,
): Promise<{ tier: TierValue; update: PriceUpdate } | null> {
  const byStart = new Map<number, PriceUpdate | null>();
  for (const tier of [Tier.A, Tier.B, Tier.C] as const) {
    if (tier < minTier) break;
    const w = tierWindow(side, anchor, tier);
    if (!byStart.has(w.lo)) byStart.set(w.lo, await f.fetchUpdateAt(feedId, w.lo));
    const u = byStart.get(w.lo) ?? null;
    if (u && fitsWindow(u, w)) return { tier, update: u };
  }
  return null;
}
