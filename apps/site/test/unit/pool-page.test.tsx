// The pool page's panels as a visitor reads them (M8c), one test per state, rendered to text.
import { describe, expect, test } from "bun:test";
import { poolCopy } from "@closari/core";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DepositRisk, Opening, PoolInfo } from "../../src/app/PoolPanels.tsx";
import type { Pool } from "../../src/live/api/types.ts";
import fixture from "../fixtures/api/pool.json" with { type: "json" };

const pool = (over: Partial<Pool> = {}): Pool => ({ ...(fixture.data as Pool), ...over });
const text = (el: ReactElement): string =>
  renderToStaticMarkup(el)
    .replaceAll("&#x27;", "'")
    .replace(/<\/?b[^>]*>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
const under = { amount: "7150000000", heldAmount: "3200000000", listed: false };

describe("pool page", () => {
  test("under the opening amount: the target, the amount so far, a bar and how to leave", () => {
    const el = <Opening pool={pool({ opening: under })} />;
    const t = text(el);
    expect(t).toContain("Markets open when the pool reaches 7,150.00 USDG.");
    expect(t).toContain("3,200.00 USDG so far, 44% of the opening amount");
    expect(t).toContain("The opening has no date, and the amount may not be reached.");
    expect(t).toContain("at once, less the 0.25% exit fee, or through the queue with no fee");
    expect(renderToStaticMarkup(el)).toMatch(/<progress[^>]*max="100"[^>]*value="44"/);
  });

  test("the amount is there but nothing is listed: no claim that markets are open", () => {
    const t = text(<Opening pool={pool({ opening: { ...under, heldAmount: "7150000000" } })} />);
    expect(t).toContain(
      "has reached the opening amount of 7,150.00 USDG. No market is listed yet.",
    );
    expect(t).not.toContain("Markets open when");
  });

  test("open, or no opening amount set: no opening section", () => {
    expect(text(<Opening pool={pool({ opening: { ...under, listed: true } })} />)).toBe("");
    expect(text(<Opening pool={pool({ opening: null })} />)).toBe("");
  });

  test("the return: past results, a negative one marked, never a rate for a year", () => {
    const el = <PoolInfo pool={pool()} />;
    const t = text(el);
    expect(t).toContain("Last 7 days: +0.41%");
    expect(t).toContain("Last 30 days: −2.10%");
    expect(renderToStaticMarkup(el)).toContain('<b class="live-negative">−2.10%</b>');
    expect(t).toContain("not a forecast. No rate is promised.");
    expect(t).not.toMatch(/per year|annual|yearly/i);
  });

  test("no history: a sentence, never a zero", () => {
    const none = { ...pool().poolReturn, days7: null, days30: null };
    const t = text(<PoolInfo pool={pool({ poolReturn: none })} />);
    expect(t).toContain("Last 7 days: No history yet");
    expect(t).toContain("Last 30 days: No history yet");
    expect(t).not.toContain(" 0.00%");
  });

  test("the order: return, source, risks, details", () => {
    const t = text(<PoolInfo pool={pool()} />);
    const at = ["Pool return", "Where it comes from", "What the pool can lose", "Details"].map(
      (h) => t.indexOf(h),
    );
    expect(at.every((x) => x >= 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  test("the most a day can cost, or that nothing is listed", () => {
    const t = text(<PoolInfo pool={pool()} />);
    expect(t).toContain("The most the pool can lose in a day at today's size 100.00 USDG");
    expect(t).toContain(
      "14 markets listed for 2026-11-25, added up: 10% of the USDG in the pool now",
    );
    const none = text(<PoolInfo pool={pool({ dayLoss: null })} />);
    expect(none).toContain("No market has been listed yet");
    expect(none).not.toContain("The most the pool can lose in a day at today's size");
  });

  test("next to the deposit button: the risks, the review status and the delay in force", () => {
    const at = (minDelaySeconds: number | null) =>
      text(<DepositRisk pool={pool({ timelock: { minDelaySeconds } })} />);
    const t = at(3_600);
    expect(t).toContain("You can lose part or all of a deposit.");
    expect(t).toContain("no insurance covers it.");
    expect(t).toContain(poolCopy.CONTRACT_REVIEW);
    expect(t).toContain(poolCopy.EXITS_SHIFT_RISK);
    expect(t).toContain("a withdrawal can have to wait in the queue");
    expect(t).toContain("pauses the coin, nobody can deposit or withdraw until it resumes");
    expect(t).toContain("waits at least 1 hour before it takes effect.");
    expect(at(172_800)).toContain("waits at least 48 hours before it takes effect.");
    // A failed read gives no number at all, not even the planned ones.
    const failed = at(null);
    expect(failed).toContain("could not be read from the chain");
    expect(failed).not.toMatch(/\d/);
    expect(text(<DepositRisk pool={null} />)).toContain("You can lose part or all of a deposit.");
  });
});
