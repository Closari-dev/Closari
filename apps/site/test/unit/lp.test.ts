import { describe, expect, test } from "bun:test";
import type { Pool } from "../../src/live/api/types.ts";
import {
  changeLines,
  DEAD_SHARES,
  depositGate,
  heldShares,
  instantRoom,
  NO_HISTORY,
  navPerShareText,
  previewDeposit,
  previewInstant,
} from "../../src/live/lp.ts";
import pool from "../fixtures/api/pool.json" with { type: "json" };

describe("lp", () => {
  test("previewDeposit follows HousePool._deposit", () => {
    expect(previewDeposit(1_000_000n, 1_005_000_000n, 980_000_000n)).toEqual({
      shares: (1_000_000n * 980_000_000n) / 1_005_000_000n,
    });
    expect(previewDeposit(5_000n, 0n, 0n)).toEqual({ shares: 5_000n - DEAD_SHARES });
    expect(previewDeposit(DEAD_SHARES, 0n, 0n)).toEqual({ error: "FirstDepositTooSmall" });
    expect(previewDeposit(1_000_000n, 0n, 10n)).toEqual({ error: "PoolInsolvent" });
  });

  test("previewInstant rounds the gross down and the exit fee up", () => {
    // 100,000 × 3,000,000 / 1,000,000 = 300,000 gross; 0.3% fee = 900.
    expect(previewInstant(100_000n, 3_000_000n, 1_000_000n, 30)).toEqual({
      gross: 300_000n,
      fee: 900n,
      net: 299_100n,
    });
    // gross 333 at 25 bps: 0.8325 → fee 1.
    expect(previewInstant(333n, 1n, 1n, 25)).toEqual({ gross: 333n, fee: 1n, net: 332n });
    expect(previewInstant(1n, 1n, 0n, 25)).toEqual({ gross: 0n, fee: 0n, net: 0n });
  });

  test("instantRoom ranks the queue ahead of instant exits", () => {
    expect(instantRoom(900n, 153n)).toBe(747n);
    expect(instantRoom(100n, 153n)).toBe(0n);
  });

  test("depositGate compares chain time with the freeze", () => {
    expect(depositGate(null, null)).toEqual({ kind: "open" });
    expect(depositGate(null, 10)).toEqual({ kind: "open" });
    expect(depositGate(100, null)).toEqual({ kind: "unknown" });
    expect(depositGate(100, 99)).toEqual({ kind: "pausing", from: 100 });
    expect(depositGate(100, 100)).toEqual({ kind: "frozen" });
    expect(depositGate(100, 101)).toEqual({ kind: "frozen" });
  });

  test("depositGate: the pool's unset freeze (null, or uint64 max passed through) is open", () => {
    // M5a pool.get sends null for HousePool's unset value, type(uint64).max; the raw value is tolerated too.
    expect(depositGate(Number(2n ** 64n - 1n), 10)).toEqual({ kind: "open" });
    expect(depositGate(Number(2n ** 64n - 1n), null)).toEqual({ kind: "open" });
  });

  test("changeLines reads the deposit basis per window", () => {
    const changes = pool.data.changes as Pool["changes"];
    expect(changeLines(changes)).toEqual([
      { label: "Past 7 days", value: "+1.03%" },
      { label: "Past 30 days", value: "+2.04%" },
      { label: "Since the pool started", value: "+2.04%" },
    ]);
    const deposit41 = {
      ...changes,
      days7: changes.days7 && {
        ...changes.days7,
        navPerShareInstant: { ...changes.days7.navPerShareInstant, changeBps: -900 },
        navPerShareDeposit: { ...changes.days7.navPerShareDeposit, changeBps: 41 },
      },
      days30: null,
      sinceStart: changes.sinceStart && {
        ...changes.sinceStart,
        navPerShareDeposit: { ...changes.sinceStart.navPerShareDeposit, changeBps: null },
      },
    };
    expect(changeLines(deposit41)).toEqual([
      { label: "Past 7 days", value: "+0.41%" },
      { label: "Past 30 days", value: NO_HISTORY },
      { label: "Since the pool started", value: NO_HISTORY },
    ]);
  });

  test("navPerShareText", () => {
    expect(navPerShareText("1025510")).toBe("1.025510 USDG");
    expect(navPerShareText(null)).toBe("—");
  });
  test("heldShares prefers the chain, then the API, else unknown", () => {
    expect(heldShares("500000000", 499_000_000n)).toBe(499_000_000n);
    expect(heldShares("500000000", 0n)).toBe(0n);
    expect(heldShares(null, 7n)).toBe(7n);
    expect(heldShares("500000000", null)).toBe(500_000_000n);
    expect(heldShares(undefined, undefined)).toBeNull();
  });
});
