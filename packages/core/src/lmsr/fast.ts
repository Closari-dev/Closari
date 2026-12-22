// Double-precision versions of lmsr.ts and prior.ts, for simulations with many thousand trades. A test holds them to the
// 60-digit ones. Never for an amount that somebody pays or is owed. Quantities and b in shares, prices from 0 to 1.

/** C(x) = m + b·ln Σ exp((x_i − m)/b). */
export function costFast(x: readonly number[], b: number): number {
  const m = Math.max(...x);
  let s = 0;
  for (const xi of x) s += Math.exp((xi - m) / b);
  return m + b * Math.log(s);
}

export function pricesFast(x: readonly number[], b: number): number[] {
  const m = Math.max(...x);
  const e = x.map((xi) => Math.exp((xi - m) / b));
  const s = e.reduce((a, v) => a + v, 0);
  return e.map((v) => v / s);
}

/** The series of normCdf in prior.ts, on the positive side, where every term has the same sign. */
export function normCdfFast(x: number): number {
  if (x < 0) return 1 - normCdfFast(-x);
  if (x > 9) return 1;
  let term = x;
  let sum = x;
  for (let k = 1; term > sum * 1e-17; k++) {
    term *= (x * x) / (2 * k + 1);
    sum += term;
  }
  return 0.5 + (Math.exp((-x * x) / 2) / Math.sqrt(2 * Math.PI)) * sum;
}

/** P(close > k) for a price `ref` now and a volatility `sigma` (a fraction) until the close. */
export function probAboveFast(ref: number, k: number, sigma: number): number {
  if (sigma <= 0) return ref > k ? 1 : 0;
  return normCdfFast((Math.log(ref / k) - (sigma * sigma) / 2) / sigma);
}

/** Bucket probabilities for strictly increasing edges, as rawPrior. */
export function rawPriorFast(ref: number, edges: readonly number[], sigma: number): number[] {
  const out: number[] = [];
  let prev = 1;
  for (const e of edges) {
    const s = probAboveFast(ref, e, sigma);
    out.push(prev - s);
    prev = s;
  }
  out.push(prev);
  return out;
}
