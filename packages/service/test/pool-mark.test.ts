import { expect, test } from "bun:test";
import { reserveAlertBps } from "../src/pool-mark.ts";

test("the mark is the pool that still lists every market after a worst day, whatever the budgets are", () => {
  const warns = (reserved: number, nav: number) =>
    reserved * 10_000 > nav * reserveAlertBps(undefined, 2_000);
  // Six markets of 2 USDC: 60 for the limit of 20%, and 12 that a day can lose.
  expect([warns(12, 100), warns(12, 72.01), warns(12, 71.9)]).toEqual([false, false, true]);
  // Three of 3 USDC: 45 for the limit, and 9.
  expect([warns(9, 54.01), warns(9, 53.9)]).toEqual([false, true]);
  // A setting has the last word, and without a limit the old default stays.
  expect([reserveAlertBps(4_500, 2_000), reserveAlertBps(undefined, undefined)]).toEqual([
    4_500, 3_500,
  ]);
});
