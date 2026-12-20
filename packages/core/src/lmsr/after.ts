import { Dec } from "./lmsr.ts";

const WAD = new Dec("1e18");

/** Prices after trading `sharesBase` (6 decimals) of outcome k, from the prices before and b (WAD). LMSR closed form:
 *  p'_k = p_k·e^δ / D, p'_j = p_j / D, D = Σ_{j≠k} p_j + p_k·e^δ, δ = ±shares·1e12 / b. Off-chain, floored to WAD. */
export function pricesAfter(
  pricesWad: readonly bigint[],
  bWad: bigint,
  k: number,
  sharesBase: bigint,
  isBuy: boolean,
): bigint[] {
  if (k < 0 || k >= pricesWad.length) throw new RangeError(`outcome ${k}`);
  const delta = new Dec((sharesBase * 10n ** 12n).toString()).div(bWad.toString());
  const e = Dec.exp(isBuy ? delta : delta.neg());
  const p = pricesWad.map((x) => new Dec(x.toString()).div(WAD));
  const denom = p.reduce((acc, pi, i) => acc.add(i === k ? pi.mul(e) : pi), new Dec(0));
  return p.map((pi, i) =>
    BigInt((i === k ? pi.mul(e) : pi).div(denom).mul(WAD).floor().toFixed(0)),
  );
}
