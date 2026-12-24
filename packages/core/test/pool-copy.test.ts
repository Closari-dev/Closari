import { describe, expect, test } from "bun:test";
import { poolCopy as C } from "../src/index.ts";

const TODAY = { dayBudget: 9_000_000n, maxReservedBps: 2_000, delaySeconds: 3_600 };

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
    const d = C.poolDisclosure(TODAY);
    expect(d.points).toEqual([
      "You can lose money, up to all of it. The pool takes the other side of every trade.",
      "In our simulation of 30 past trading days with one skilled trader, the pool lost money on 20 of the 30 days, and on average.",
      "The markets use up to 9 USDG a day of the pool, whatever its size. The rest lies unused in the contracts and brings in nothing. Raising the budgets raises the risk; that takes the timelock.",
      "The open markets together can use at most 20% of the pool.",
      "The team can change limits, budgets and price feeds 1 hour after it announces the change.",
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

  test("the figures in force: what is not known is said, never guessed", () => {
    expect(C.changesText(172_800)).toContain("48 hours after it announces");
    expect(C.changesText(0)).toBe(
      "The team can change limits, budgets and price feeds at once: there is no delay now.",
    );
    expect(C.dayLimit(1_250)).toContain("at most 12.5% of the pool");
    const none = C.poolDisclosure({ dayBudget: null, maxReservedBps: null, delaySeconds: null });
    expect(none.points).toHaveLength(9);
    expect(none.points.filter((p) => p.includes("could not be read"))).toHaveLength(3);
  });

  test("the minimums", () => {
    expect(C.MIN_DEPOSIT).toBe(5_000_000n);
    expect(C.minimumsText(C.MIN_DEPOSIT, "10000000", 25)).toBe(
      "A deposit is at least 5 USDG. A queued withdrawal must be worth at least 10 USDG at the current value; whoever holds less leaves by the instant withdrawal, with its 0.25% fee.",
    );
    expect(C.minimumsText("5000000", null, null)).toContain("could not be read now; whoever");
  });

  test("nothing beside the risk sounds like a promise", () => {
    const all = [C.POOL_FUNDING, ...C.poolDisclosure(TODAY).points].join(" ");
    expect(all).not.toMatch(/\b(profit|gain|income|interest|annual|per year|APR)\b/i);
  });
});
