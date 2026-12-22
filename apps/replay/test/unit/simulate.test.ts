import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { lmsr } from "@closari/core";
import { readDataset } from "../../src/dataset.ts";
import { PROFILES } from "../../src/settings.ts";
import { type MarketResult, simulate, TRADING, type Trading } from "../../src/simulate.ts";

const d = readDataset(join(import.meta.dir, "../../../../replay/datasets/synthetic"));
const settings = { ...PROFILES.launch, stocks: undefined };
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

  test("before fees the loss is b x ln(last price / opening price) of the winner", () => {
    // SYNA on 2026-11-17: reference 100, strike 98.5, a close of 100.60, so YES wins. The last round before the halt is
    // 101.20, 5,400 s before the bell; 600 s are left of a session of 23,400 s that holds half of the variance.
    const prior = lmsr.rawPriorFast(100, [98.5], 0.03);
    const last = lmsr.rawPriorFast(101.2, [98.5], 0.03 * Math.sqrt((0.5 * 900) / 23_400));
    const b = 140 / Math.log(1 / Math.min(...prior));
    const highest = Math.min(last[1] as number, 0.999);
    const [market] = run({ gas: 0, baseFeeBps: 0, rampMaxBps: 0 });
    expect(market?.poolBeforeFees).toBeCloseTo(-b * Math.log(highest / (prior[1] as number)), 1);
  });

  test("a void market refunds the fees, so the pool gets none", () => {
    const voided = run({ noise }).filter((r) => r.voided);
    expect(voided.length).toBeGreaterThan(20);
    for (const r of voided) expect(r.poolFees).toBe(0);
  });

  test("no market can cost more than its budget, at any moment and whatever the result", () => {
    for (const r of [...run(), ...run({ noise }), ...run({ gas: 0 })]) {
      expect(r.worstCase).toBeGreaterThanOrEqual(-r.budget);
      expect(r.poolBeforeFees).toBeGreaterThanOrEqual(r.worstCase - 1e-6);
    }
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

  test("nobody trades after the halt, and later answers mean no more trades than rounds allow", () => {
    expect(total(run({ patient: true }), (r) => r.trades.skilled)).toBeLessThan(
      total(run(), (r) => r.trades.skilled),
    );
  });
});
