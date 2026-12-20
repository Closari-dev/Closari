// TypeScript mirror of contracts/src/lib/PriceMath.sol. BigInt division truncates toward zero, as Solidity does.
const WAD = 10n ** 18n;

/** Pyth (price, conf, expo) → 8 decimals, rounding toward zero. */
export function to8(price: bigint, conf: bigint, expo: number): { price8: bigint; conf8: bigint } {
  if (!Number.isInteger(expo) || expo < -18 || expo > 18) throw new RangeError(`expo ${expo}`);
  const shift = expo + 8;
  if (shift >= 0) {
    const m = 10n ** BigInt(shift);
    return { price8: price * m, conf8: conf * m };
  }
  const d = 10n ** BigInt(-shift);
  return { price8: price / d, conf8: conf / d };
}

/** Share terms → token terms: price × scale / 1e18. */
export function toTokenTerms(share8: bigint, wad: bigint): bigint {
  return (share8 * wad) / WAD;
}

export function toTokenTermsConf(conf8: bigint, wad: bigint): bigint {
  return (conf8 * wad) / WAD;
}

/** Token terms → share-price equivalent for display (Backend §3.11): price × 1e18 / scale. */
export function shareEquivalent8(token8: bigint, wad: bigint): bigint {
  if (wad === 0n) throw new RangeError("zero scale");
  return (token8 * WAD) / wad;
}
