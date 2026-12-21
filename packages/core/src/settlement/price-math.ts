// The one display conversion left (Backend §3.11). Settlement never converts units: feed answers are token terms (C18).
const WAD = 10n ** 18n;

/** Token terms → share-price equivalent for display: price × 1e18 / scale. */
export function shareEquivalent8(token8: bigint, wad: bigint): bigint {
  if (wad === 0n) throw new RangeError("zero scale");
  return (token8 * WAD) / wad;
}
