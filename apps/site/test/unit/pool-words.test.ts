// The pool's words on the pages that do not load core, and in the README: the same as core's, with the launch's figures.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { poolCopy } from "@closari/core";
import { launch, launchMarket } from "../../src/markets.js";
import * as words from "../../src/pool-words.js";
import { CHAIN_CLOCK, COINBASE_TRUST } from "../../src/site-words.js";

const README = readFileSync(join(import.meta.dir, "../../../../README.md"), "utf8").replace(
  /\s+/g,
  " ",
);
const DAY_BUDGET = 9_000_000n;

describe("the pool's words", () => {
  test("the site's copies are core's", () => {
    for (const k of [
      "POOL_FUNDING",
      "LOSE_ALL",
      "SIMULATION",
      "CONTRACT_REVIEW",
      "CLOSING",
      "ENTRY_COST",
      "GUARDIAN_VOID",
      "FREEZE_RULE",
      "QUEUE_RULE",
    ] as const)
      expect([k, words[k]]).toEqual([k, poolCopy[k]]);
    expect(words.DAILY_USE).toBe(poolCopy.dailyUse(DAY_BUDGET));
    expect(words.DAY_LIMIT).toBe(poolCopy.dayLimit(2_000));
    expect(words.CHANGES).toBe(
      poolCopy.changesText({ delaySeconds: 3_600, exitFeeCapBps: 100, reservedCapBps: 5_000 }),
    );
    expect(words.SMALL_HOLDING).toBe(poolCopy.smallHolding(10_000_000n));
    expect(words.MINIMUMS).toBe(poolCopy.minimumsText(poolCopy.MIN_DEPOSIT, 10_000_000n, 25));
  });

  test("the day's figure is the launch's: three markets with their budget", () => {
    expect(launchMarket()).toBeDefined();
    expect(BigInt(3 * launch.budget) * 1_000_000n).toBe(DAY_BUDGET);
  });

  test("the README has every point in the same words", () => {
    for (const t of [
      words.POOL_FUNDING,
      words.LOSE_ALL,
      words.SIMULATION,
      words.DAILY_USE,
      words.CONTRACT_REVIEW,
      words.CLOSING,
      words.FREEZE_RULE,
      words.QUEUE_RULE,
      words.MINIMUMS,
      words.DAY_LIMIT,
      words.CHANGES,
      words.ENTRY_COST,
      words.SMALL_HOLDING,
      words.GUARDIAN_VOID,
      COINBASE_TRUST,
      CHAIN_CLOCK,
    ])
      expect(README).toContain(t);
    expect(README).not.toMatch(/takes no deposits/);
  });
});
