import { describe, expect, test } from "bun:test";
import {
  clampSlippage,
  deadlineFor,
  maxTotalFor,
  minNetFor,
  minOut,
} from "../../src/live/tx/order.ts";

describe("order bounds", () => {
  test("maxTotalFor rounds up", () => {
    expect(maxTotalFor(1_000_000n, 50)).toBe(1_005_000n);
    expect(maxTotalFor(999_999n, 50)).toBe(1_004_999n);
  });
  test("minNetFor and minOut round down", () => {
    expect(minNetFor(1_000_000n, 50)).toBe(995_000n);
    expect(minNetFor(999_999n, 50)).toBe(994_999n);
    expect(minOut(999_999n, 50)).toBe(994_999n);
  });
  test("clampSlippage", () => {
    expect(clampSlippage(1)).toBe(10);
    expect(clampSlippage(9999)).toBe(500);
    expect(clampSlippage(Number.NaN)).toBe(50);
    expect(clampSlippage(100)).toBe(100);
  });
  test("deadlineFor", () => {
    expect(deadlineFor(1000, 2000)).toBe(1120n);
    expect(deadlineFor(1000, 1100)).toBe(1099n);
    expect(() => deadlineFor(1000, 1001)).toThrow(RangeError);
  });
});
