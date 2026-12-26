import { describe, expect, test } from "bun:test";
import { poolCopy as C } from "../src/index.ts";

const TODAY = {
  dayBudget: 9_000_000n,
  maxReservedBps: 2_000,
  delaySeconds: 3_600,
  exitFeeCapBps: 100,
  reservedCapBps: 5_000,
  minRequest: 10_000_000n,
};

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
      "In our simulation of 95 past trading days on Base (10 August to 23 December 2026) with NVDA, TSLA, AMZN, GOOGL, INTC and MSTR, 2 USDC a market and one skilled trader, the pool lost money on 71 of the 95 days, and on average 2.18 USDC a day.",
      "The markets use up to 9 USDC a day of the pool, whatever its size. The rest lies unused in the contracts and brings in nothing.",
      "The open markets together can use at most 20% of the pool.",
      "With 1 hour of notice the team can raise the budgets, choose another price source and raise the exit fee to 1%. If the team's keys were stolen, up to 50% of the pool could be at risk in one day.",
      "The guardian, also the team, can void a market before trading ends; that can move money between traders and the pool.",
      "Whoever controls Coinbase's keys for a stock token could change its share ratio, or pause its price, shortly before the close and undo it again. The day could then settle on a wrong price. The contracts refuse only a price that is more than double or less than half the day's reference price. Closari's monitor raises an alert, but nobody can undo a settled day.",
      "If Base stops for a while, its clock can lie behind real time afterwards, and trades could then be made with knowledge of later prices. Closari pauses its own quotes while the clock is late, and the guardian can void the open markets before trading ends. This follows from a rule that Base documents; it is partly unproven.",
      "A deposit can be worth less right after it is made, while trades are open, and is then often refused. The best time is after the day's settlement and before the next day's opening trade.",
      "The contracts have not had an external review yet.",
      "The team can close deposits at once. Nobody at Closari can switch off withdrawals. An instant withdrawal needs free cash in the pool, and a queued one waits until the day's traded markets are settled. Circle, the issuer of USDC, can freeze the pool's address, pause USDC for everybody and replace USDC's contract code.",
      "Once a market of the day has traded, deposits pause from 9:00 ET until the day's traded markets are settled.",
      "A queued withdrawal has no fee and cannot be cancelled. It is paid, oldest first, when the day's traded markets are settled, or once 24 hours have passed and no traded market is open, as far as the pool's free cash covers it.",
      "Shares worth less than 10 USDC cannot be queued. When others have queued so much that the queue takes all of the free cash, whoever holds less has to wait until the evening's last settlement.",
    ]);
    expect(d.accept).toBe("I have read this. I can lose all of the money that I deposit.");
    expect(d.version).toMatch(/^\d{4}-\d{2}-\d{2}\.\d+$/);
  });

  test("the day's use of the pool names the amount in force, and none when it is not known", () => {
    const amounts = [9_000_000n, "10500000", 1_260_000_000n].map((x) => C.dailyUse(x));
    expect(amounts.map((t) => /up to ([\d.,]+) USDC a day/.exec(t)?.[1])).toEqual([
      "9",
      "10.5",
      "1,260",
    ]);
    expect(C.dailyUse(null)).not.toMatch(/\d/);
    expect(C.dailyUse(null)).toContain("could not be read");
  });

  test("the figures in force: what is not known is said, never guessed", () => {
    expect(C.changesText({ ...TODAY, delaySeconds: 172_800 })).toStartWith(
      "With 48 hours of notice",
    );
    expect(C.changesText({ ...TODAY, delaySeconds: 0 })).toStartWith(
      "At once, for there is no delay now, the team can",
    );
    expect(C.entryText("944270000")).toBe(
      "Right after the deposit your shares would be worth 944.27 USDC.",
    );
    expect(C.confirmEntryText({ worth: 97_600_000n, cost: 2_400_000n })).toBe(
      "Right after the deposit your shares would be worth 97.6 USDC. 2.4 USDC go to those who are in the pool already. If you wait until after the day's settlement, a deposit does not have this cost.",
    );
    expect(C.refusedEntryText("16:05 ET")).toEndWith(
      "Try again after 16:05 ET, when the day is settled.",
    );
    expect(C.refusedEntryText(null)).toEndWith("Try again after the day's settlement.");
    expect(C.entryCostText({ worth: 944_270_000n, cost: 55_730_000n, costBps: 558 })).toBe(
      "Right after the deposit your shares would be worth 944.27 USDC. That is 55.73 USDC (5.58%) less than you pay, because open trades stretch the pool's price. It settles minutes after the bell.",
    );
    expect(C.dayLimit(1_250)).toContain("at most 12.5% of the pool");
    const none = C.poolDisclosure({
      dayBudget: null,
      maxReservedBps: null,
      delaySeconds: null,
      exitFeeCapBps: null,
      reservedCapBps: null,
      minRequest: null,
    });
    expect(none.points).toHaveLength(14);
    expect(none.points.filter((p) => p.includes("could not be read"))).toHaveLength(3);
  });

  test("the minimums", () => {
    expect(C.MIN_DEPOSIT).toBe(12_000_000n);
    expect(C.minimumsText(C.MIN_DEPOSIT, "10000000", 25)).toBe(
      "A deposit is at least 12 USDC. A queued withdrawal must be worth at least 10 USDC at the current value; whoever holds less leaves by the instant withdrawal, with its 0.25% fee.",
    );
    expect(C.minimumsText("5000000", null, null)).toContain("could not be read now; whoever");
  });

  test("nothing beside the risk sounds like a promise", () => {
    const all = [C.POOL_FUNDING, ...C.poolDisclosure(TODAY).points].join(" ");
    expect(all).not.toMatch(/\b(profit|gain|income|interest|annual|per year|APR)\b/i);
  });
});
