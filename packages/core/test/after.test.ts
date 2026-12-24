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

describe("maxTrade", () => {
  const E18 = 10n ** 18n;
  const P_MIN = 10n ** 15n;
  const lowest = (p: bigint[]) => p.reduce((a, x) => (x < a ? x : a));
  test("the largest trade leaves every price at the market's limit, and a little more goes past it", () => {
    for (const b of [1n, 4n, 1_682n].map((x) => x * E18))
      for (const p of [
        [E18 / 2n, E18 / 2n],
        [E18 / 5n, (4n * E18) / 5n],
        [E18 / 4n, E18 / 2n, E18 / 4n],
      ])
        for (const [k] of p.entries())
          for (const isBuy of [true, false]) {
            const most = lmsr.maxTrade(p, b, k, isBuy);
            const more = most + b / 10n ** 12n / 1_000n;
            expect(lowest(lmsr.pricesAfter(p, b, k, most, isBuy))).toBeGreaterThanOrEqual(P_MIN);
            expect(lowest(lmsr.pricesAfter(p, b, k, more, isBuy))).toBeLessThan(P_MIN);
          }
  });
  test("a market of 4 shares takes about 30 at even prices; one trade is 20 b at most; none at the limit", () => {
    const even = [E18 / 2n, E18 / 2n];
    const four = lmsr.maxTrade(even, 4n * E18, 1, true);
    expect([four > 27_000_000n, four < 28_000_000n]).toEqual([true, true]);
    // From one end to the other it would be 13.8 b, so 20 b binds only where a price stands past the limit.
    const edge = [E18 - 10n ** 9n, 10n ** 9n];
    expect(lmsr.maxTrade(edge, 4n * E18, 1, true)).toBeLessThanOrEqual(80_000_000n);
    expect(lmsr.maxTrade([P_MIN, E18 - P_MIN], 4n * E18, 1, true)).toBe(0n);
    expect(lmsr.maxTrade([P_MIN, E18 - P_MIN], 4n * E18, 0, false)).toBe(0n);
    expect(() => lmsr.maxTrade(even, E18, 2, true)).toThrow(RangeError);
  });
});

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
