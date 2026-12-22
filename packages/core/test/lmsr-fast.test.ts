import { describe, expect, test } from "bun:test";
import { lmsr } from "../src/index.ts";

const WAD = 10n ** 18n;

describe("the double-precision LMSR against the 60-digit one", () => {
  test("cost, for two and three outcomes, near and far apart", () => {
    for (const b of [100, 118.4, 511, 100_000])
      for (const q of [
        [0, 0],
        [0, 40],
        [12.5, 0, 300],
        [0, 900, 899.5],
        [2_000, 1, 0],
      ]) {
        const exact = lmsr.costWad(
          q.map((v) => BigInt(Math.round(v * 1e6)) * 10n ** 12n),
          BigInt(Math.round(b * 1e6)) * 10n ** 12n,
        );
        const expected = Number(exact.div(WAD.toString()));
        expect(Math.abs(lmsr.costFast(q, b) - expected)).toBeLessThan(1e-9 * Math.max(1, expected));
      }
  });

  test("prices add up to one and are the slope of the cost", () => {
    const [q, b] = [[12.5, 0, 90], 118.4] as const;
    const p = lmsr.pricesFast(q, b);
    expect(p.reduce((a, v) => a + v, 0)).toBeCloseTo(1, 12);
    p.forEach((v, k) => {
      const more = q.map((x, i) => (i === k ? x + 1e-4 : x));
      expect((lmsr.costFast(more, b) - lmsr.costFast(q, b)) / 1e-4).toBeCloseTo(v, 5);
    });
  });

  test("opening prices", () => {
    for (const vol of [100, 300, 410])
      for (const edges of [[9_850_000_000n], [9_500_000_000n], [9_850_000_000n, 10_150_000_000n]]) {
        const exact = lmsr.rawPrior(10_000_000_000n, edges, vol).map(Number);
        const fast = lmsr.rawPriorFast(
          100,
          edges.map((e) => Number(e) / 1e8),
          vol / 10_000,
        );
        for (const [i, v] of fast.entries())
          expect(Math.abs(v - (exact[i] as number))).toBeLessThan(1e-12);
      }
  });

  test("a price that can no longer move is on one side of the strike", () => {
    expect(lmsr.rawPriorFast(101, [100], 0)).toEqual([0, 1]);
    expect(lmsr.rawPriorFast(99, [100], 0)).toEqual([1, 0]);
  });
});
