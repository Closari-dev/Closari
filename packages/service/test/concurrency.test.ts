import { expect, test } from "bun:test";
import { limiter, mapLimit } from "../src/concurrency.ts";

test("mapLimit keeps the order and the limit", async () => {
  let inFlight = 0;
  let peak = 0;
  const out = await mapLimit([5, 1, 4, 2, 3], 2, async (n) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await Bun.sleep(n);
    inFlight--;
    return n * 10;
  });
  expect(out).toEqual([50, 10, 40, 20, 30]);
  expect(peak).toBe(2);
});

test("limiter: calls from anywhere share the limit, run in order, and a failure gives its place back", async () => {
  const gate = limiter(2);
  const started: number[] = [];
  let inFlight = 0;
  let peak = 0;
  const call = (n: number) =>
    gate(async () => {
      started.push(n);
      peak = Math.max(peak, ++inFlight);
      await Bun.sleep(5);
      inFlight--;
      if (n % 2) throw new Error(`no ${n}`);
      return n;
    });
  const out = await Promise.allSettled([0, 1, 2, 3, 4, 5].map(call));
  expect(out.map((r) => (r.status === "fulfilled" ? r.value : "failed"))).toEqual([
    0,
    "failed",
    2,
    "failed",
    4,
    "failed",
  ]);
  expect(started).toEqual([0, 1, 2, 3, 4, 5]);
  expect(peak).toBe(2);
  expect(await call(6)).toBe(6);
});
