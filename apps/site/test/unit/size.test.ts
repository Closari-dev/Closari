// Order sizes from a market's depth, held to the shared maths that the contract's tests hold to.
import { describe, expect, test } from "bun:test";
import { lmsr } from "@closari/core";
import {
  defaultSize,
  largestOrder,
  moveWarning,
  quickSizes,
  sizeStep,
  tooLargeText,
} from "../../src/live/size.ts";

const { Dec } = lmsr;
const wad = (x: number) => BigInt(Math.round(x * 1e9)) * 10n ** 9n;
/** b of a market with this budget (USDC) and lowest opening price. */
const depth = (budget: number, least: number) =>
  BigInt(
    new Dec(budget)
      .div(Dec.ln(new Dec(1).div(least)))
      .mul("1e18")
      .floor()
      .toFixed(0),
  );
const SMALL = depth(2, 0.4925); // one market of the launch: about 2.8 shares
const LAUNCH_140 = depth(140, 0.3044); // about 118 shares
const DEEP = depth(2_000, 0.5); // about 2,885 shares

describe("sizes that fit the market", () => {
  test("a market of 2 USDC: tenths of a share, and a third of one to begin with", () => {
    expect(sizeStep(SMALL)).toBe(0.1);
    expect(defaultSize(SMALL)).toBe(0.3);
    expect(quickSizes(SMALL)).toEqual([0.3, 0.7, 1, 2]);
  });
  test("a market of 140 USDC", () => {
    expect(sizeStep(LAUNCH_140)).toBe(1);
    expect(defaultSize(LAUNCH_140)).toBe(10);
    expect(quickSizes(LAUNCH_140)).toEqual([10, 20, 50, 100]);
  });
  test("a deep market keeps the usual sizes", () => {
    expect(sizeStep(DEEP)).toBe(1);
    expect(defaultSize(DEEP)).toBe(100);
    expect(quickSizes(DEEP)).toEqual([10, 50, 100, 250]);
  });
  test("what the ticket opens with moves the price by 3 cents at most, and never warns", () => {
    for (const b of [10n ** 18n, SMALL, LAUNCH_140, DEEP])
      for (const p of [0.1, 0.5, 0.9]) {
        const before = [wad(1 - p), wad(p)];
        const size = BigInt(Math.round(defaultSize(b) * 1e6));
        const after = lmsr.pricesAfter(before, b, 1, size, true)[1] as bigint;
        expect(Number(after - wad(p)) / 1e16).toBeLessThan(3.2);
        expect(moveWarning({ side: "buy", before: wad(p), after, average: after })).toBeNull();
      }
  });
  test("the smallest market that the contract allows, 1 share", () => {
    const b = 10n ** 18n;
    expect([sizeStep(b), defaultSize(b)]).toEqual([0.01, 0.1]);
    expect(quickSizes(b)).toEqual([0.1, 0.2, 0.5, 1]);
    expect([defaultSize(0n), quickSizes(0n)]).toEqual([1, []]);
  });
});

describe("the largest order", () => {
  const step = (b: bigint) => BigInt(Math.round(sizeStep(b) * 1e6));
  const least = (prices: bigint[], b: bigint, k: number, shares: bigint, buy: boolean) =>
    lmsr.pricesAfter(prices, b, k, shares, buy).sort((x, y) => (x < y ? -1 : 1))[0] as bigint;
  test("it keeps every price in the contract's bounds, and a little more would not", () => {
    const cases: [bigint[], bigint][] = [
      [[wad(0.5), wad(0.5)], SMALL],
      [[wad(0.93), wad(0.07)], SMALL],
      [[wad(0.38), wad(0.62)], LAUNCH_140],
      [[wad(0.35), wad(0.31), wad(0.34)], LAUNCH_140],
      [[wad(0.2), wad(0.5), wad(0.3)], DEEP],
    ];
    for (const [prices, b] of cases)
      for (const side of ["buy", "sell"] as const)
        for (let k = 0; k < prices.length; k++) {
          const most = largestOrder(side, k, prices, b);
          expect(most).toBeGreaterThan(0n);
          expect(least(prices, b, k, most, side === "buy")).toBeGreaterThanOrEqual(10n ** 15n);
          // One per cent and one step more is over the bound.
          const more = (most * 101n) / 100n + step(b) + 1n;
          expect(least(prices, b, k, more, side === "buy")).toBeLessThan(10n ** 15n);
        }
  });
  test("a launch market takes about 19 shares from an even price", () => {
    expect(largestOrder("buy", 1, [wad(0.5), wad(0.5)], SMALL)).toBe(19_400_000n);
    expect(tooLargeText(19_400_000n)).toBe(
      "This market takes at most 19.4 shares in one order. A larger one would push a price under 0.1¢.",
    );
  });
  test("a price at its limit takes nothing more; an unknown outcome neither", () => {
    expect(largestOrder("buy", 1, [wad(0.001), wad(0.999)], SMALL)).toBe(0n);
    expect(largestOrder("sell", 0, [wad(0.001), wad(0.999)], SMALL)).toBe(0n);
    expect(largestOrder("buy", 5, [wad(0.5), wad(0.5)], SMALL)).toBe(0n);
    expect(tooLargeText(0n)).toContain("No order of this kind fits this market now");
  });
});

describe("what the order does to the price", () => {
  test("a large move is said in words, for a buy and a sale", () => {
    const buy = { side: "buy" as const, before: wad(0.5), after: wad(0.61), average: wad(0.556) };
    expect(moveWarning(buy)).toBe(
      "This order moves the price a lot: from 50.0¢ to 61.0¢. You pay 55.6¢ a share on average. A smaller order costs less per share.",
    );
    expect(moveWarning({ ...buy, side: "sell", after: wad(0.4), average: wad(0.45) })).toBe(
      "This order moves the price a lot: from 50.0¢ to 40.0¢. You get 45.0¢ a share on average. A smaller order brings more per share.",
    );
  });
  test("a small move or an unknown price says nothing", () => {
    const q = { side: "buy" as const, before: wad(0.5), after: wad(0.549), average: wad(0.52) };
    expect(moveWarning(q)).toBeNull();
    expect(moveWarning({ ...q, after: wad(0.55) })).not.toBeNull();
    expect(moveWarning({ ...q, after: null })).toBeNull();
    expect(moveWarning({ ...q, before: undefined })).toBeNull();
  });
});
