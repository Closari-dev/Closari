import { describe, expect, test } from "bun:test";
import { lmsr, units } from "../src/index.ts";

const WAD = 10n ** 18n;
/** Exact LMSR prices from quantities (WAD), floored to WAD like the contract. */
function exactPrices(x: bigint[], bWad: bigint): bigint[] {
  const b = new lmsr.Dec(bWad.toString());
  const e = x.map((v) => lmsr.Dec.exp(new lmsr.Dec(v.toString()).div(b)));
  const s = e.reduce((a, v) => a.add(v), new lmsr.Dec(0));
  return e.map((v) => BigInt(v.div(s).mul(WAD.toString()).floor().toFixed(0)));
}

describe("pricesAfter", () => {
  test("matches the exact prices after a buy and a sell within 1e-12", () => {
    const bWad = 50_000n * 10n ** 18n;
    const x = [3_000n * 10n ** 18n, 1_000n * 10n ** 18n, 0n];
    const before = exactPrices(x, bWad);
    const shares = 2_500_000_000n; // 2,500 shares in base units
    const within = (got: bigint[], want: bigint[]) =>
      got.forEach((p, i) => {
        const w = want[i] as bigint;
        expect((p > w ? p - w : w - p) <= 1_000_000n).toBe(true);
      });
    const xb = [...x];
    xb[1] = (xb[1] as bigint) + shares * 10n ** 12n;
    within(lmsr.pricesAfter(before, bWad, 1, shares, true), exactPrices(xb, bWad));
    const xs = [...x];
    xs[0] = (xs[0] as bigint) - shares * 10n ** 12n;
    within(lmsr.pricesAfter(before, bWad, 0, shares, false), exactPrices(xs, bWad));
  });
});

describe("units", () => {
  test("share-price equivalent divides by the snapshot", () => {
    expect(units.shareEquivalent(9_000_000_000n, 3n * 10n ** 17n)).toBe(30_000_000_000n);
    expect(units.DISPLAY_ONLY).toBe("display only");
  });
});
