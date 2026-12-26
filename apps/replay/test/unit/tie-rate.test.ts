import { describe, expect, test } from "bun:test";
import { atLeast, changes, interval, shareWithStep, tiesAtTheClose } from "../../src/tie-rate.ts";

test("each day against the close before it, and nothing from the last date on", () => {
  const closes = new Map([
    ["2026-08-10", 1],
    ["2026-08-05", 100],
    ["2026-08-07", 99],
    ["2026-08-06", 110],
  ]);
  expect(changes(closes, "2026-08-10")).toEqual([
    { iso: "2026-08-06", by: 1.1 },
    { iso: "2026-08-07", by: 0.9 },
  ]);
});

test("the tie zone is 0.5% of the new price to each side, its edges included", () => {
  // 100 / 1.005 = 99.5025 and 100 / 0.995 = 100.5025 are the edges for a strike of 100.
  expect(tiesAtTheClose([1, 0.99503, 1.00502])).toBe(3);
  expect(tiesAtTheClose([0.99501, 1.00504, 1.1, 0.9])).toBe(0);
});

describe("the strike rounded to 0.50", () => {
  test("no change at all is a tie wherever half a step is less than the tie zone", () => {
    // Half a step is 0.25: more than 0.5% of a price of 20, less than 0.5% of a price of 100.
    expect(shareWithStep([1], 100)).toBe(1);
    expect(shareWithStep([1], 20)).toBeLessThan(1);
  });

  test("at a price of 100 a change of 0.4% is a tie on a part of the places only", () => {
    // The strike lies up to 0.25 to each side of 100. At 100.40 it is a tie down to 99.90: 0.35 of the 0.50.
    expect(shareWithStep([1.004], 100)).toBeCloseTo(0.7, 1);
  });
});

test("Wilson's interval: 10 of 100 is 5.5% to 17.4%", () => {
  const [low, high] = interval(10, 100);
  expect(low).toBeCloseTo(0.0552, 4);
  expect(high).toBeCloseTo(0.1744, 4);
});

test("the chance of so many ties or more, with a chance of its own for each market", () => {
  expect(atLeast(0, [0.1, 0.2])).toBeCloseTo(1, 12);
  expect(atLeast(1, [0.1, 0.2])).toBeCloseTo(1 - 0.9 * 0.8, 12);
  expect(atLeast(2, [0.1, 0.2])).toBeCloseTo(0.02, 12);
  // Three heads or more in five throws of a coin.
  expect(atLeast(3, [0.5, 0.5, 0.5, 0.5, 0.5])).toBeCloseTo(0.5, 12);
});
