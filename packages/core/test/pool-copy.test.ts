import { describe, expect, test } from "bun:test";
import { poolCopy as C } from "../src/index.ts";

describe("pool copy", () => {
  test("durationText", () => {
    const seconds = [1, 60, 5_400, 3_600, 7_200, 172_800, 259_200, 2_592_000];
    expect(seconds.map(C.durationText)).toEqual([
      "1 second",
      "1 minute",
      "90 minutes",
      "1 hour",
      "2 hours",
      "48 hours",
      "3 days",
      "30 days",
    ]);
  });

  test("delayText: the delay in force, then the plan; no number when the read failed", () => {
    expect(C.delayText(3_600)).toBe(
      "A change to the contracts' settings waits at least 1 hour before it takes effect. The plan is 1 hour during the launch period and 48 hours after it.",
    );
    expect(C.delayText(0)).toStartWith("A change to the contracts' settings has no delay now.");
    for (const none of [null, undefined]) {
      expect(C.delayText(none)).toContain("could not be read");
      expect(C.delayText(none)).not.toMatch(/\d/);
    }
  });

  // Decided in writing on 2026-12-24. The words are repeated here on purpose: a change must be a decision, not an edit.
  test("the disclosure: every point, in this order and in these words", () => {
    const d = C.poolDisclosure(9_000_000n);
    expect(d.points).toEqual([
      "You can lose money, up to all of it. The pool takes the other side of every trade.",
      "In our simulation of 30 past trading days with one skilled trader, the pool lost money on 20 of the 30 days, and on average.",
      "The markets use up to 9 USDG a day of the pool, whatever its size. Raising the budgets raises the risk; that takes the timelock.",
      "The contracts have not had an external review yet.",
      "The team can close deposits at once. Nobody at Closari can stop withdrawals.",
      "Once a market of the day has traded, deposits pause from 9:00 ET until the day's traded markets are settled.",
      "A queued withdrawal has no fee and cannot be cancelled. It is paid, oldest first, when the day's traded markets are settled, or once 24 hours have passed and no traded market is open, as far as the pool's free cash covers it.",
    ]);
    expect(d.accept).toBe("I have read this. I can lose all of the money that I deposit.");
    expect(d.version).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test("the day's use of the pool names the amount in force, and none when it is not known", () => {
    const amounts = [9_000_000n, "10500000", 1_260_000_000n].map((x) => C.dailyUse(x));
    expect(amounts.map((t) => /up to ([\d.,]+) USDG a day/.exec(t)?.[1])).toEqual([
      "9",
      "10.5",
      "1,260",
    ]);
    expect(C.dailyUse(null)).not.toMatch(/\d/);
    expect(C.dailyUse(null)).toContain("could not be read");
  });

  test("nothing beside the risk sounds like a promise", () => {
    const all = [C.POOL_FUNDING, ...C.poolDisclosure(9_000_000n).points].join(" ");
    expect(all).not.toMatch(/\b(profit|gain|income|interest|annual|per year|APR)\b/i);
  });
});
