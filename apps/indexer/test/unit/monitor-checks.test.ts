import { describe, expect, test } from "bun:test";
import {
  bundleFindings,
  dayVoidRolling,
  dayVoidStop,
  headGap,
  LagTracker,
  lateSettlement,
  marketInvariants,
  poolReserve,
  poolSolvency,
  voidLossStop,
} from "../../src/monitor/checks.ts";
import { A } from "../support/index.ts";

const keys = (fs: ({ key: string } | null)[]) =>
  fs.filter((f): f is { key: string } => f !== null).map((f) => f.key);

describe("monitor rules (spec §7)", () => {
  test("head gap: more than 20 blocks apart", () => {
    expect(headGap(100n, 80n)).toBeNull();
    expect(headGap(100n, 79n)?.key).toBe("headGap");
    expect(headGap(100n, null)).toBeNull();
  });

  test("indexer lag only after 2 minutes over the limit, and it clears", () => {
    const l = new LagTracker();
    expect(l.check(0n, 301n, 0, 300)).toBeNull();
    expect(l.check(0n, 301n, 119_999, 300)).toBeNull();
    expect(l.check(0n, 301n, 120_000, 300)?.severity).toBe("warn");
    expect(l.check(1n, 301n, 130_000, 300)).toBeNull();
    expect(l.check(0n, 400n, 140_000, 300)).toBeNull(); // the clock restarted
  });

  test("day voids: 7-day rolling rate above 10% (warn) and 3 consecutive days above 10% (critical)", () => {
    const d = (dayId: number, finals: number, voided: number) => ({ dayId, finals, voided });
    const calm = [1, 2, 3, 4, 5, 6, 7].map((i) => d(i, 10, 1));
    expect(dayVoidRolling(calm)).toBeNull();
    expect(dayVoidStop(calm)).toBeNull();
    const rolling = [...calm.slice(0, 6), d(7, 10, 2)];
    expect(dayVoidRolling(rolling)?.severity).toBe("warn");
    expect(dayVoidStop(rolling)).toBeNull();
    const stop = [
      d(1, 10, 0),
      d(2, 10, 0),
      d(3, 10, 0),
      d(4, 10, 0),
      d(5, 10, 2),
      d(6, 10, 2),
      d(7, 10, 2),
    ];
    expect(dayVoidStop(stop)?.severity).toBe("critical");
    expect(dayVoidRolling([d(0, 10, 9), ...calm])).toBeNull(); // only the last 7 trading days count
  });

  test("void loss: above 25% of the voided budgets over any 5 trading days", () => {
    const v = (dayId: number, budget: bigint, returned: bigint) => ({ dayId, budget, returned });
    const ok = [v(1, 100n, 80n), v(2, 0n, 0n), v(3, 100n, 75n), v(4, 0n, 0n), v(5, 0n, 0n)];
    expect(voidLossStop(ok)).toBeNull();
    const bad = [
      v(1, 100n, 80n),
      v(2, 100n, 60n),
      v(3, 0n, 0n),
      v(4, 0n, 0n),
      v(5, 0n, 0n),
      v(6, 0n, 0n),
    ];
    expect(voidLossStop(bad)?.key).toBe("voidLossStop");
  });

  test("pool solvency and reserve", () => {
    const p = {
      usdgBalance: 100n,
      freeCash: 60n,
      owedTotal: 40n,
      lpHeld: 5n,
      queuedShares: 5n,
      reserved: 35n,
      navInstant: 100n,
    };
    expect(poolSolvency(p)).toEqual([]);
    expect(keys(poolSolvency({ ...p, usdgBalance: 99n, lpHeld: 4n }))).toEqual([
      "poolSolvency:usdg",
      "poolSolvency:lp",
    ]);
    expect(poolReserve(p, 3_500)).toBeNull();
    expect(poolReserve({ ...p, reserved: 36n }, 3_500)?.key).toBe("poolReserve");
  });

  test("I1 for trading markets; I2 in its trading and final forms; the codes are i1 and i2", () => {
    const m = {
      address: A(1),
      state: 0,
      cash: 100n,
      liability: 100n,
      feeEscrow: 5n,
      paidOut: 0n,
      balance: 105n,
      returned: 0n,
    };
    expect(marketInvariants(m)).toEqual([]);
    expect(keys(marketInvariants({ ...m, liability: 101n }))).toEqual([`i1:${A(1)}`]);
    expect(keys(marketInvariants({ ...m, balance: 104n }))).toEqual([`i2:${A(1)}`]);
    expect(marketInvariants({ ...m, liability: 101n, balance: 104n }).map((f) => f.code)).toEqual([
      "i1",
      "i2",
    ]);
    const final = { ...m, state: 1, liability: 999n, balance: 50n, paidOut: 50n, returned: 5n };
    expect(marketInvariants(final)).toEqual([]);
    expect(keys(marketInvariants({ ...final, returned: 4n }))).toEqual([`i2:${A(1)}`]);
  });

  test("late settlement", () => {
    expect(
      keys(lateSettlement([{ token: A(1), dayId: 5, closeTs: 1_000, final: false }], 2_801)),
    ).toEqual([`lateSettlement:${A(1)}:5`]);
    expect(
      lateSettlement([{ token: A(1), dayId: 5, closeTs: 1_000, final: false }], 2_800),
    ).toEqual([]);
    expect(lateSettlement([{ token: A(1), dayId: 5, closeTs: 1_000, final: true }], 9_999)).toEqual(
      [],
    );
  });

  test("bundles: a recompute mismatch is critical; unverifiable proofs are warn and never a mismatch", () => {
    const row = { level: 1, ok: true, recomputeOk: true as boolean | null, unavailable: false };
    expect(bundleFindings([{ token: A(1), dayId: 5, ...row }])).toEqual([]);
    const fs = bundleFindings([
      { token: A(1), dayId: 5, ...row, recomputeOk: false },
      { token: A(2), dayId: 5, ...row, level: 0, ok: false, unavailable: true },
      { token: A(3), dayId: 5, ...row, level: 1, ok: false }, // a failed accumulator check keeps level 1
      { token: A(4), dayId: 5, ...row, level: 0, ok: false, recomputeOk: null, unavailable: true }, // incomplete
    ]);
    expect(fs.map((f) => [f.key, f.severity])).toEqual([
      [`recompute:${A(1)}:5`, "critical"],
      [`proofUnverifiable:${A(2)}:5`, "warn"],
      [`proofUnverifiable:${A(3)}:5`, "warn"],
      [`proofUnverifiable:${A(4)}:5`, "warn"],
    ]);
    // Even an ok flag does not make a null recompute a mismatch (nor a pass).
    expect(
      bundleFindings([{ token: A(5), dayId: 5, ...row, recomputeOk: null }]).map((f) => f.code),
    ).toEqual(["proofUnverifiable"]);
  });
});
