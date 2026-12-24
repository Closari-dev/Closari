import { Dec } from "./lmsr.ts";

const WAD = new Dec("1e18");

/** LMSRMarket: after a trade every price is at least this (Constants.P_MIN), and one trade is at most 20 b (MAX_TRADE_B). */
const P_MIN = new Dec("1e15").div(WAD);
const MAX_TRADE_B = 20;

/** The most shares (6 decimals) of outcome k that one trade can buy or sell at these prices. The market reverts on a larger
 *  one, although its quote may still answer. A base unit below the exact figure, so that the market takes it. In a small
 *  market this is little: with b of 4 shares and a price of 0.50, about 30. */
export function maxTrade(
  pricesWad: readonly bigint[],
  bWad: bigint,
  k: number,
  isBuy: boolean,
): bigint {
  if (k < 0 || k >= pricesWad.length) throw new RangeError(`outcome ${k}`);
  const p = pricesWad.map((x) => new Dec(x.toString()).div(WAD));
  const own = p[k] as InstanceType<typeof Dec>;
  const others = p.filter((_, i) => i !== k);
  const rest = others.reduce((acc, x) => acc.add(x), new Dec(0));
  if (own.lte(0) || rest.lte(0)) return 0n;
  // Buying makes the other prices fall together, and the smallest of them reaches the limit. Selling makes this one fall.
  const factor = isBuy
    ? Dec.min(...others)
        .div(P_MIN)
        .sub(rest)
        .div(own)
    : own.mul(new Dec(1).sub(P_MIN)).div(P_MIN.mul(rest));
  if (factor.lte(1)) return 0n;
  const shares = Dec.min(Dec.ln(factor), MAX_TRADE_B).mul(bWad.toString()).div("1e12");
  const whole = BigInt(shares.floor().toFixed(0));
  return whole > 0n ? whole - 1n : 0n;
}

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
