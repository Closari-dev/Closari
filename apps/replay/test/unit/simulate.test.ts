import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { calendar, lmsr } from "@closari/core";
import { readDataset } from "../../src/dataset.ts";
import { PROFILES } from "../../src/settings.ts";
import {
  budgetGate,
  byDay,
  type Funding,
  leastPool,
  type MarketResult,
  poolPlan,
  simulate,
  TRADING,
  type Trading,
  tradingOf,
} from "../../src/simulate.ts";

const d = readDataset(join(import.meta.dir, "../../../../replay/datasets/synthetic"));
const settings = { ...PROFILES.nine, stocks: undefined };
const small = { ...PROFILES.launch, stocks: undefined };
const run = (change: Partial<Trading> = {}) => simulate(d, settings, { ...TRADING, ...change });
const total = (rows: MarketResult[], of: (r: MarketResult) => number) =>
  rows.reduce((a, r) => a + of(r), 0);
const noise = { multiple: 10, size: 20, seed: 1 };

describe("the simulation on the synthetic days", () => {
  test("nobody trades: the pool keeps its budget", () => {
    for (const r of run({ gas: 1e9 })) expect(r.poolBeforeFees).toBeCloseTo(0, 9);
  });

  test("the pool's result is the opposite of the traders', fees and gas apart", () => {
    for (const r of run({ noise })) {
      const gas = r.trades.skilled * TRADING.gas;
      const fees = r.poolFees / 0.8;
      // Core's exact cost books the pool, the fast one the traders: they agree to a hundredth of a cent.
      expect(Math.abs(r.poolBeforeFees + r.skilled + r.uninformed + gas + fees)).toBeLessThan(1e-4);
    }
  });

  test("trading ends when the session opens: the last price before it decides the pool's result", () => {
    // SYNA on 2026-11-17: reference 100, strike 98.5, a close of 100.60, so YES wins. Before fees the pool's result is
    // minus b x ln(last price / opening price) of the winner.
    const session = d.sessions.find((x) => x.iso === "2026-11-17") as calendar.Session;
    const listedAt = d.blocks[0]?.listing.ts ?? 0;
    const { openTs } = session;
    const last = (d.rounds.SYNA ?? []).filter((r) => r.updatedAt < openTs).at(-1);
    const grid = listedAt + Math.floor((openTs - 1 - listedAt) / 900) * 900;
    const at = Math.max(grid, last?.updatedAt ?? 0);
    const bellBefore = openTs - 63_000;
    // Half of the day's variance lies between the bell before and the open, and that much is still to come after it.
    const left = 1 - 0.5 * ((at - bellBefore) / 63_000);
    const price = Number(last?.answer) / 1e8;
    const prior = lmsr.rawPriorFast(100, [98.5], 0.03);
    const end = lmsr.rawPriorFast(price, [98.5], 0.03 * Math.sqrt(left));
    const b = 140 / Math.log(1 / Math.min(...prior));
    const [market] = run({ gas: 0, baseFeeBps: 0, rampMaxBps: 0 });
    expect(market?.poolBeforeFees).toBeCloseTo(
      -b * Math.log((end[1] as number) / (prior[1] as number)),
      1,
    );
  });

  test("a void market refunds the fees, so the pool gets none", () => {
    const voided = run({ noise }).filter((r) => r.voided);
    expect(voided.length).toBeGreaterThan(20);
    for (const r of voided) expect(r.poolFees).toBe(0);
  });

  test("after a corporate action or a tie the pool has its whole budget: the opening prices are paid", () => {
    const rows = [...run(), ...run({ noise }), ...run({ gas: 0 })];
    const atOpening = ["CORP_ACTION", "TIE_ZONE"];
    for (const reason of atOpening) {
      const some = rows.filter((r) => r.outcome === reason && r.volume.skilled > 0);
      expect(some.length).toBeGreaterThan(5);
      for (const r of some) expect(r.poolBeforeFees).toBeGreaterThanOrEqual(-1e-6);
    }
    // The averages of every other void can cost it money.
    const others = rows.filter((r) => r.voided && !atOpening.includes(String(r.outcome)));
    expect(others.some((r) => r.poolBeforeFees < -1)).toBe(true);
  });

  test("no market can cost more than its budget, at any moment and whatever the result", () => {
    for (const r of [...run(), ...run({ noise }), ...run({ gas: 0 })]) {
      expect(r.worstCase).toBeGreaterThanOrEqual(-r.budget);
      expect(r.poolBeforeFees).toBeGreaterThanOrEqual(r.worstCase - 1e-6);
    }
  });

  test("the launch profile: one market of 2 USDC a stock and day, traded, and never over its budget", () => {
    const rows = simulate(d, small, tradingOf(small));
    expect(rows).toHaveLength(34);
    expect(rows.every((r) => r.kind === "ABOVE" && r.budget === 2)).toBe(true);
    expect(total(rows, (r) => r.trades.skilled)).toBeGreaterThan(34);
    expect(budgetGate(rows)).toMatchObject({ markets: 34, above: 0 });
    // SYNA on 2026-11-17: strike and reference 100, so the opening prices are near one half, and b is 2 / ln(1 / 0.494).
    const b = 2 / Math.log(1 / Math.min(...lmsr.rawPriorFast(100, [100], 0.03)));
    expect(b).toBeCloseTo(2.836, 3);
    expect(tradingOf(small)).toMatchObject({ baseFeeBps: 25, gas: 0.02, rampMaxBps: 250 });
  });

  test("the same seed gives the same trades, another seed others", () => {
    expect(run({ noise })).toEqual(run({ noise }));
    const volume = (seed: number) =>
      total(run({ noise: { ...noise, seed } }), (r) => r.volume.uninformed);
    expect(volume(1)).not.toBe(volume(2));
    // 10 times the budget of each market, give or take the draw of the sizes.
    const wanted = 10 * total(run(), (r) => r.budget);
    expect(Math.abs(volume(1) / wanted - 1)).toBeLessThan(0.1);
  });

  test("a patient trader trades less often", () => {
    expect(total(run({ patient: true }), (r) => r.trades.skilled)).toBeLessThan(
      total(run(), (r) => r.trades.skilled),
    );
  });
});

describe("the pool over the days", () => {
  const days = [-1_000, 400, -900, 100, -700].map((result, i) => ({ iso: `day ${i + 1}`, result }));

  const plan = (opening: number, more: Partial<Funding> = {}) =>
    poolPlan(days, { opening, least: 7_000, below: 7_000, to: opening, ...more });

  test("the least opening amount, by hand", () => {
    // Before each listing the pool has moved by 0, -1000, -600, -1500 and -1400: 1,500 over the least at the most. What the
    // last day costs does not matter for these five listings.
    expect(plan(8_500)).toMatchObject({ needed: 8_500, lists: 5, stopsOn: null, end: 6_400 });
  });

  test("a pool that is too small stops, and stays where it is", () => {
    expect(plan(8_000)).toMatchObject({ lists: 3, stopsOn: "day 4", end: 6_500 });
  });

  test("top-ups bring it back to the amount asked for", () => {
    // 8,000, then 7,000, 7,400, 6,500: a top-up of 1,500 before day 4.
    expect(plan(8_000).topUps).toEqual([{ iso: "day 4", amount: 1_500 }]);
    expect(plan(8_500).topUps).toEqual([]);
  });

  test("a higher mark fills up earlier, but not before the opening listing", () => {
    // 7,500 is under the mark of 7,600, but it is the opening amount. Then 6,500: to 9,000. After it 9,400, 8,500, 8,600.
    expect(plan(7_500, { below: 7_600, to: 9_000 }).topUps).toEqual([
      { iso: "day 2", amount: 2_500 },
    ]);
    // Too small to list at all: filled up before the opening listing.
    expect(plan(6_000, { to: 9_000 }).topUps[0]).toEqual({ iso: "day 1", amount: 3_000 });
  });

  test("the pool that a day needs: the limit for one market, or the one for all of them", () => {
    expect(leastPool(PROFILES.launch, 6)).toBe(60); // 12 / 20%, over 2 / 5% = 40
    expect(leastPool(PROFILES.nine, 9)).toBe(2_800); // 140 / 5%, over 1,260 / 50% = 2,520
    expect(leastPool(PROFILES.nine, 15)).toBe(4_200); // 2,100 / 50%
    expect(leastPool(PROFILES.production, 7)).toBeCloseTo(266_666.67, 1); // 2,000 / 0.75%
  });

  test("a day adds up its markets, with the pool's part of the fees", () => {
    const rows = run({ noise });
    const days = byDay(rows);
    expect(days.map((x) => x.iso)).toEqual([...new Set(rows.map((r) => r.iso))].sort());
    const all = total(rows, (r) => r.poolBeforeFees + r.poolFees);
    expect(days.reduce((a, x) => a + x.result, 0)).toBeCloseTo(all, 6);
  });

  test("the budget gate counts a market that could cost more than its budget", () => {
    const rows = run();
    expect(budgetGate(rows)).toMatchObject({ markets: rows.length, above: 0 });
    const [one] = rows as [MarketResult];
    expect(budgetGate([{ ...one, worstCase: -140.01 }]).above).toBe(1);
    expect(budgetGate([{ ...one, worstCase: -70, poolBeforeFees: -35 }]).largest).toBe(0.5);
  });
});

test("core's halt is the open, and the fee ramp is the half hour before it", () => {
  const session = d.sessions.find((x) => x.iso === "2026-11-17") as calendar.Session;
  expect(calendar.haltTs(session)).toBe(session.openTs);
  expect(calendar.rampStartTs(session)).toBe(session.openTs - 1_800);
});
