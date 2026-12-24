// Order sizes that fit a market, from its depth b. A market of 3 USDG has b of about 4 shares and 100 shares are
// impossible there; one of 2,000 USDG has about 2,900. Estimates for the ticket: the API's quote and the contract decide.
import { formatShares, UNIT, wadToCents } from "./format.ts";

const shareCount = (bWad: bigint): number => Number(bWad / 10n ** 12n) / 1e6;

/** x rounded down to one digit: 4.2 to 4, 29 to 20, 0.53 to 0.5. */
function oneDigit(x: number): number {
  const e = Math.floor(Math.log10(x));
  const digit = Math.floor(x / 10 ** e + 1e-9);
  return Number((digit * 10 ** e).toPrecision(1));
}

/** What the +/- of the size field adds: 1 share, or a tenth or a hundredth of one in a small market. */
export function sizeStep(bWad: bigint): number {
  const b = shareCount(bWad);
  return b >= 20 ? 1 : b >= 2 ? 0.1 : 0.01;
}

const QUICK = [10, 50, 100, 250] as const;
const OF_DEPTH = [1 / 8, 1 / 4, 1 / 2, 1] as const;

/** The quick buttons: 10 to 250 shares in a deep market, an eighth of the depth to all of it in a small one. */
export function quickSizes(bWad: bigint): number[] {
  const b = shareCount(bWad);
  if (b <= 0) return [];
  const sizes = QUICK.map((q, i) => Math.min(q, oneDigit(b * (OF_DEPTH[i] as number))));
  return [...new Set(sizes)];
}

/** What the ticket opens with: a quarter of the depth moves an even market by about 6 cents. At most 100 shares. */
export function defaultSize(bWad: bigint): number {
  const b = shareCount(bWad);
  return b <= 0 ? 1 : Math.min(100, oneDigit(b / 4));
}

/** The contract keeps every price between 0.1 and 99.9 cents, and a trade under 20 b. */
const P_MIN = 0.001;
const MAX_TRADE_B = 20;

/**
 * The largest order that the prices allow, in base units, rounded down to the size field's step; 0n when none is
 * possible. A buy pushes the other outcomes down to the least price, a sale the outcome itself.
 */
export function largestOrder(
  side: "buy" | "sell",
  outcome: number,
  pricesWad: readonly bigint[],
  bWad: bigint,
): bigint {
  const prices = pricesWad.map((p) => Number(p) / 1e18);
  const p = prices[outcome];
  const b = shareCount(bWad);
  if (p === undefined || p <= 0 || p >= 1 || b <= 0) return 0n;
  const least = Math.min(...prices.filter((_, i) => i !== outcome));
  // With x = e^(shares / b): a buy leaves the others at price / (1 - p + p x), a sale the outcome at p / (p + (1 - p) x).
  const x = side === "buy" ? (least / P_MIN - (1 - p)) / p : (p * (1 / P_MIN - 1)) / (1 - p);
  if (!(x > 1)) return 0n;
  const step = sizeStep(bWad);
  // A thousandth off: the price can move a little before the order is mined.
  const shares = Math.min(Math.log(x), MAX_TRADE_B) * b * 0.999;
  const steps = Math.floor(shares / step + 1e-9);
  return (BigInt(steps) * UNIT) / BigInt(Math.round(1 / step));
}

export const tooLargeText = (largest: bigint): string =>
  largest === 0n
    ? "No order of this kind fits this market now: its price is at the limit of 0.1¢ or 99.9¢."
    : `This market takes at most ${formatShares(largest)} shares in one order. A larger one would push a price under 0.1¢.`;

/** From here on an order's effect on the price is said in words: 5 cents. */
const LARGE_MOVE_WAD = 5n * 10n ** 16n;

/** A plain warning when the order moves the outcome's price a lot; null for a small move or an unknown price. */
export function moveWarning(q: {
  side: "buy" | "sell";
  before: bigint | undefined;
  after: bigint | null;
  average: bigint;
}): string | null {
  if (q.before === undefined || q.after === null) return null;
  const move = q.after > q.before ? q.after - q.before : q.before - q.after;
  if (move < LARGE_MOVE_WAD) return null;
  const [verb, more] = q.side === "buy" ? ["pay", "costs less"] : ["get", "brings more"];
  return `This order moves the price a lot: from ${wadToCents(q.before)} to ${wadToCents(q.after)}. You ${verb} ${wadToCents(q.average)} a share on average. A smaller order ${more} per share.`;
}
