import { describe, expect, test } from "bun:test";
import { ALERT_CODES } from "@closari/service";
import type { Finding } from "../../src/context.ts";
import {
  bundleFindings,
  dayVoidRolling,
  dayVoidStop,
  type FeedState,
  feedFindings,
  feedUnmeasured,
  headGap,
  inTradingWindow,
  LagTracker,
  lateSettlement,
  marketInvariants,
  medianStepBps,
  poolReserve,
  poolSolvency,
  poolUnbooked,
  settledPhaseChangeAt,
  stepWindowStart,
  UNBOOKED_MIN,
  voidLossStop,
} from "../../src/monitor/checks.ts";
import { A } from "../support/index.ts";

const keys = (fs: ({ key: string } | null)[]) =>
  fs.filter((f): f is { key: string } => f !== null).map((f) => f.key);

const severity = (f: Finding | null) => f && ALERT_CODES[f.code].severity;

describe("monitor rules (spec §7)", () => {
  test("head gap: more than 15 seconds apart, however many blocks that is", () => {
    const gap = (apart: number | null | undefined, secondary: bigint | null = 1n) =>
      headGap({ primary: 100n, secondary, secondaryDown: false, apart });
    expect(gap(15)).toBeNull();
    expect(gap(16)?.key).toBe("headGap");
    expect(gap(16)?.detail).toMatchObject({ seconds: 16 });
    for (const unknown of [null, undefined]) expect(gap(unknown, null)).toBeNull();
  });

  test("indexer lag only after 2 minutes over the limit, and it clears", () => {
    const l = new LagTracker();
    expect(l.check(0n, 301n, 0, 300)).toBeNull();
    expect(l.check(0n, 301n, 119_999, 300)).toBeNull();
    expect(severity(l.check(0n, 301n, 120_000, 300))).toBe("warn");
    expect(l.check(1n, 301n, 130_000, 300)).toBeNull();
    expect(l.check(0n, 400n, 140_000, 300)).toBeNull(); // the clock restarted
  });

  test("day voids: 7-day rolling rate above 10% (warn) and 3 consecutive days above 10% (critical)", () => {
    const d = (dayId: number, finals: number, voided: number) => ({ dayId, finals, voided });
    const calm = [1, 2, 3, 4, 5, 6, 7].map((i) => d(i, 10, 1));
    expect(dayVoidRolling(calm)).toBeNull();
    expect(dayVoidStop(calm)).toBeNull();
    const rolling = [...calm.slice(0, 6), d(7, 10, 2)];
    expect(severity(dayVoidRolling(rolling))).toBe("warn");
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
    expect(severity(dayVoidStop(stop))).toBe("critical");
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
    // More than the books hold is no shortfall, however much it is.
    expect(poolSolvency({ ...p, usdgBalance: p.usdgBalance + 10n ** 12n })).toEqual([]);
    expect(keys(poolSolvency({ ...p, usdgBalance: 99n, lpHeld: 4n }))).toEqual([
      "poolSolvency:usdg",
      "poolSolvency:lp",
    ]);
    // It is an info from 1 USDC on: anybody can send dust.
    expect(poolUnbooked(p)).toBeNull();
    expect(poolUnbooked({ ...p, usdgBalance: 99n })).toBeNull();
    expect(poolUnbooked({ ...p, usdgBalance: 100n + UNBOOKED_MIN - 1n })).toBeNull();
    expect(poolUnbooked({ ...p, usdgBalance: 100n + UNBOOKED_MIN })).toMatchObject({
      key: "poolUnbooked",
      detail: { amount: UNBOOKED_MIN },
    });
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
      keys(lateSettlement([{ token: A(1), dayId: 5, closeTs: 1_000, final: false }], 1_601)),
    ).toEqual([`lateSettlement:${A(1)}:5`]);
    expect(
      lateSettlement([{ token: A(1), dayId: 5, closeTs: 1_000, final: false }], 1_600),
    ).toEqual([]);
    expect(lateSettlement([{ token: A(1), dayId: 5, closeTs: 1_000, final: true }], 9_999)).toEqual(
      [],
    );
  });

  test("bundles: a mismatch is critical; a rule failure is warn; a level below the expected one is its own warn", () => {
    const row = {
      level: 2,
      ok: true,
      recomputeOk: true as boolean | null,
      expired: false,
      sameBlock: null as "latest" | "token" | null,
    };
    expect(bundleFindings([{ token: A(1), dayId: 5, ...row }], 2)).toEqual([]);
    const fs = bundleFindings(
      [
        { token: A(1), dayId: 5, ...row, recomputeOk: false },
        { token: A(2), dayId: 5, ...row, level: 0, ok: false, recomputeOk: null }, // incomplete
        { token: A(3), dayId: 5, ...row, level: 1, ok: false }, // a failed check keeps level 1
        { token: A(4), dayId: 5, ...row, level: 1 }, // settled, rule-checked only (an RPC read failed)
        { token: A(5), dayId: 5, ...row, level: 1, expired: true }, // expired: level 1 is its ceiling
      ],
      2,
    );
    expect(fs.map((f) => [f.key, severity(f)])).toEqual([
      [`recompute:${A(1)}:5`, "critical"],
      [`proofUnverifiable:${A(2)}:5`, "warn"],
      [`proofUnverifiable:${A(3)}:5`, "warn"],
      [`proofLevel:${A(4)}:5`, "warn"],
    ]);
    // A shortfall is never the critical recompute alert, whatever caused it.
    expect(fs.find((f) => f.key === `proofLevel:${A(4)}:5`)?.code).toBe("proofLevelShortfall");
    // With an archive RPC level 3 is expected; an ok flag never makes a null recompute a pass.
    expect(bundleFindings([{ token: A(6), dayId: 5, ...row }], 3).map((f) => f.code)).toEqual([
      "proofLevelShortfall",
    ]);
    expect(
      bundleFindings([{ token: A(7), dayId: 5, ...row, level: 3, recomputeOk: null }], 3).map(
        (f) => f.code,
      ),
    ).toEqual(["proofUnverifiable"]);
    // Stopped at level 2 by the settlement block itself: never a shortfall, a code of its own; warn when the token state
    // (the void at the bell) is the unset check, info when only the feed's latest round is.
    const sb = bundleFindings(
      [
        { token: A(8), dayId: 5, ...row, sameBlock: "latest" },
        { token: A(9), dayId: 5, ...row, sameBlock: "token" },
      ],
      3,
    );
    expect(sb.map((f) => [f.code, f.key, severity(f)])).toEqual([
      ["proofLevelSameBlock", `proofLevelSameBlock:${A(8)}:5`, "info"],
      ["proofLevelSameBlockToken", `proofLevelSameBlockToken:${A(9)}:5`, "warn"],
    ]);
    expect(sb.every((f) => !f.msg.includes("read failed"))).toBe(true);
  });

  test("feed alerts: stale in the session, access controller, phase change for a day, step above the band", () => {
    const base: FeedState = {
      token: A(1),
      ticker: "NVDA",
      feed: A(0xc1),
      tieBandBps: 50,
      unreadable: false,
      updatedAt: 1_000_000,
      phase: 1,
      accessController: A(0),
      medianStepBps: 52,
      lastPhase: { phase: 1, changedAt: 0 },
      settledPhaseChangeAt: null,
    };
    const keys = (s: Partial<FeedState>, now: number, session: boolean) =>
      feedFindings([{ ...base, ...s }], now, session).map((f) => `${f.key}:${severity(f)}`);
    expect(keys({}, 1_000_000 + 72_000, true)).toEqual([]);
    expect(keys({}, 1_000_000 + 72_001, true)).toEqual([`feedStale:${A(0xc1)}:warn`]);
    expect(keys({}, 1_000_000 + 72_001, false)).toEqual([]);
    expect(keys({ accessController: A(0xac) }, 1_000_000, true)).toEqual([
      `feedAccessController:${A(0xc1)}:critical`,
    ]);
    expect(
      keys({ lastPhase: { phase: 2, changedAt: 1_000_000 } }, 1_000_000 + 86_399, false),
    ).toEqual([`feedPhaseChange:${A(0xc1)}:critical`]);
    expect(
      keys({ lastPhase: { phase: 2, changedAt: 1_000_000 } }, 1_000_000 + 86_400, false),
    ).toEqual([]);
    // A settlement whose evidence shows a phase switch (seen from the chain records, even with no live sighting).
    expect(keys({ settledPhaseChangeAt: 1_000_000 }, 1_000_000 + 86_399, false)).toEqual([
      `feedPhaseChange:${A(0xc1)}:critical`,
    ]);
    expect(keys({ settledPhaseChangeAt: 1_000_000 }, 1_000_000 + 86_400, false)).toEqual([]);
    expect(keys({ medianStepBps: 62.5 }, 1_000_000, false)).toEqual([]);
    expect(keys({ medianStepBps: 62.6 }, 1_000_000, false)).toEqual([
      `feedStepAboveBand:${A(0xc1)}:warn`,
    ]);
    expect(
      keys({ medianStepBps: null, updatedAt: null, accessController: null }, 9e9, true),
    ).toEqual([]);
    // A proxy whose latestRoundData reverts: its own alert, at any hour.
    const reverts = { unreadable: true, updatedAt: null, phase: null, lastPhase: null };
    expect(keys(reverts, 9e9, false)).toEqual([`feedUnreadable:${A(0xc1)}:critical`]);
    // What was not read is not over: the open alerts under these keys stay. An age matters in the session only.
    const unmeasured = (s: Partial<FeedState>, session: boolean) =>
      feedUnmeasured([{ ...base, ...s }], session).map((k) => k.replace(`:${A(0xc1)}`, ""));
    expect(unmeasured({}, true)).toEqual([]);
    expect(unmeasured({ medianStepBps: null }, true)).toEqual(["feedStepAboveBand"]);
    expect(unmeasured({ ...reverts, accessController: null }, true)).toEqual([
      "feedStale",
      "feedAccessController",
      "feedPhaseChange",
    ]);
    expect(unmeasured(reverts, false)).toEqual(["feedPhaseChange"]);
  });

  test("a phase switch seen in the settlement records (spec §16)", () => {
    const id = (phase: bigint, n: bigint) => (phase << 64n) | n;
    const day = (r: bigint, l: bigint, settledAt: number) => ({
      roundId: r,
      latestRoundId: l,
      settledAt,
    });
    expect(settledPhaseChangeAt([])).toBeNull();
    expect(settledPhaseChangeAt([day(id(1n, 7n), id(1n, 8n), 500)])).toBeNull();
    // Settled after a switch with the old phase's last round (phase-end evidence).
    expect(settledPhaseChangeAt([day(id(1n, 7n), id(2n, 1n), 500)])).toBe(500);
    // The phase moved between two settlements (inside the earlier day's window, or later).
    expect(
      settledPhaseChangeAt([day(id(2n, 3n), id(2n, 4n), 900), day(id(1n, 7n), id(1n, 8n), 500)]),
    ).toBe(900);
    expect(
      settledPhaseChangeAt([day(id(2n, 3n), id(2n, 4n), 900), day(id(2n, 1n), id(2n, 2n), 500)]),
    ).toBeNull();
  });

  test("the median step of a round series, in bps of the previous answer", () => {
    expect(medianStepBps([])).toBeNull();
    expect(medianStepBps([10_000n])).toBeNull();
    expect(medianStepBps([10_000n, 10_050n, 10_000n])).toBe((50 + 49.75) / 2);
    expect(medianStepBps([10_000n, 10_070n, 10_000n, 10_070n])).toBe(70);
  });

  test("the trading window and the five-session step window come from the NYSE calendar", () => {
    const wed = { open: 1_795_617_000, close: 1_795_640_400 }; // 2026-11-25
    expect(inTradingWindow(wed.open)).toBe(true);
    expect(inTradingWindow(wed.close)).toBe(true);
    expect(inTradingWindow(wed.open - 1)).toBe(false);
    expect(inTradingWindow(1_795_712_400)).toBe(false); // Thanksgiving noon ET, 2026-11-26
    // Five sessions back from Wednesday's close: Wed 25, Tue 24, Mon 23, Fri 20, Thu 19 (open 09:30 ET).
    expect(stepWindowStart(wed.close)).toBe(1_795_098_600);
  });
});
