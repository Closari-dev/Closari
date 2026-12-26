import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { readDataset } from "../../src/dataset.ts";
import { dips, outside, placeOf, tokenDays } from "../../src/precision.ts";

const rounds = (...x: [ts: number, price: number][]) => x.map(([ts, price]) => ({ ts, price }));

describe("short dips and spikes", () => {
  test("NVDA after the bell of 2026-12-09: 132.80, 125.69, 130.14, 132.21", () => {
    // 16:35:03, 16:40:33, 16:41:03 and 16:42:04, in seconds after the earliest one.
    const seen = rounds([0, 132.8], [330, 125.69], [360, 130.14], [421, 132.21]);
    const found = dips(seen, 0.01);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ from: 330, peak: 330, back: 421 });
    // 125.69 / 132.80 - 1. At 130.14 less than two thirds of it were taken back.
    expect(found[0]?.move).toBeCloseTo(-0.0535, 4);
    expect(dips(seen, 0.06)).toEqual([]);
  });

  test("a move that stays, or that comes back after more than 15 minutes, is none", () => {
    expect(dips(rounds([0, 100], [60, 97], [120, 97.2], [180, 96.9]), 0.01)).toEqual([]);
    expect(dips(rounds([0, 100], [60, 97], [961, 100]), 0.01)).toEqual([]);
    expect(dips(rounds([0, 100], [60, 97], [960, 100]), 0.01)).toHaveLength(1);
  });

  test("a spike counts like a dip, and two of them are counted apart", () => {
    const two = rounds(
      [0, 100],
      [60, 102],
      [120, 100],
      [5_000, 100.4],
      [5_060, 98],
      [5_120, 100.2],
    );
    expect(dips(two, 0.01).map((x) => Math.sign(x.move))).toEqual([1, -1]);
  });
});

test("the place of a moment in the trading day", () => {
  const day = [{ iso: "x", openTs: 10_000, closeTs: 33_400 }];
  const at = [9_999, 10_000, 31_599, 31_600, 33_399, 33_400, 36_999, 37_000];
  expect(at.map((ts) => placeOf(ts, day))).toEqual([
    "other times",
    "regular hours",
    "regular hours",
    "last half hour",
    "last half hour",
    "hour after the bell",
    "hour after the bell",
    "other times",
  ]);
});

test("a round against the minute prices: inside, outside, and nothing to compare with", () => {
  const bars = new Map<number, [number, number]>([
    [600, [99, 101]],
    [660, [100, 102]],
  ]);
  expect(outside(bars, 665, 98.99)).toBeCloseTo(0.0001, 4);
  expect(outside(bars, 665, 101.5)).toBe(0);
  expect(outside(bars, 665, 104.04)).toBeCloseTo(0.02, 10);
  expect(outside(bars, 5_000, 100)).toBeNull();
});

describe("the settlement price against an official close", () => {
  const d = readDataset(join(import.meta.dir, "../../../../replay/datasets/synthetic"));
  const one = structuredClone(d);
  one.manifest.tickers = one.manifest.tickers.slice(0, 1);
  one.tokens.SYNA = one.tokens.SYNA?.slice(0, 1) ?? [];
  // SYNA on 2026-11-17: reference and strike 100, settled at 100.60 with a multiplier of 1.
  const against = (close: number) => tokenDays(one, { SYNA: new Map([["2026-11-17", close]]) })[0];

  test("the gap, and the result that the official close gives on the same strike", () => {
    expect(against(100.6)).toMatchObject({ gap: 0, settled: "yes", official: "yes", side: "yes" });
    expect(against(100.2)).toMatchObject({ settled: "yes", official: "tie", side: "yes" });
    expect(against(99)).toMatchObject({
      ...{ settled: "yes", official: "no", side: "no" },
      ...{ own: "yes", dayVoid: false },
    });
    expect(against(100)?.gap).toBeCloseTo(0.006, 10);
  });

  test("a day without an official close is an error, not left out", () => {
    expect(() => tokenDays(one, { SYNA: new Map() })).toThrow("SYNA 2026-11-17: no official close");
  });
});
