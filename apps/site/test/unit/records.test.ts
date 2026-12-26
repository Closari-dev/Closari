import { describe, expect, test } from "bun:test";
import { KILL_CRITERIA } from "@closari/core";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SettlementTable } from "../../src/app/RecordParts.tsx";
import type { AlertRow, Stats, StatusSettlement } from "../../src/live/api/types.ts";
import {
  dayRows,
  ethText,
  lagText,
  latestFinalDay,
  PRE_LAUNCH,
  parseSettlementRoute,
  rateText,
  relayStateText,
  SEVERITY_TEXT,
  safetyRows,
  settlementPath,
  sortAlerts,
  thresholdFigure,
  thresholdResult,
  USDG_MODE_TEXT,
} from "../../src/live/records.ts";

describe("status wording", () => {
  test("lag reads N blocks (M s)", () => {
    expect(lagText(12, 30)).toBe("12 blocks (30 s)");
    expect(lagText(1, 2)).toBe("1 block (2 s)");
    expect(lagText(1200, 3000)).toBe("1,200 blocks (3,000 s)");
    expect(lagText(null, null)).toBe("Not known yet");
    expect(lagText(3, null)).toBe("3 blocks");
  });

  test("severity is a word for each level", () => {
    expect(SEVERITY_TEXT).toEqual({ critical: "Critical", warn: "Warning", info: "Info" });
  });

  test("alerts sort critical first, then by last seen", () => {
    const a = (severity: AlertRow["severity"], lastSeen: number): AlertRow => ({
      key: `${severity}${lastSeen}`,
      code: `${severity}${lastSeen}`,
      source: "indexer",
      severity,
      since: 0,
      lastSeen,
      count: 1,
      resolvedAt: null,
    });
    const out = sortAlerts([a("info", 9), a("warn", 1), a("critical", 1), a("warn", 5)]);
    expect(out.map((x) => x.code)).toEqual(["critical1", "warn5", "warn1", "info9"]);
  });

  test("relay state and fees", () => {
    expect(relayStateText({ enabled: false, paused: false })).toBe("Off");
    expect(relayStateText({ enabled: true, paused: true })).toBe("Paused");
    expect(relayStateText({ enabled: true, paused: false })).toBe("On");
    expect(ethText("4000000000000000")).toBe("0.004 ETH");
    expect(ethText("1000000000000000000")).toBe("1 ETH");
    expect(ethText("0")).toBe("0 ETH");
  });

  test('the USDC mode reads "Not probed yet" before the first probe', () => {
    expect(USDG_MODE_TEXT.unknown).toBe("Not probed yet");
    expect(USDG_MODE_TEXT.permit2).toBe("Permit2");
  });
});

describe("stats wording", () => {
  test("the pre-launch banner", () => {
    expect(PRE_LAUNCH).toBe("Pre-launch: counted from the first indexed block.");
  });

  test("threshold figures and results (M5a statuses)", () => {
    expect(thresholdFigure("cumulativeVolume", "500000000000")).toBe("500,000 USDC");
    expect(thresholdFigure("uniqueWallets", 250)).toBe("250");
    expect(thresholdFigure("activeMarkets7dAvg", "14.285714285714286")).toBe("14.3");
    expect(thresholdFigure("activeMarkets7dAvg", null)).toBe("—");
    expect(thresholdResult({ date: "2027-01-15", status: "PENDING" })).toBe(
      "Pending until 2027-01-15",
    );
    expect(thresholdResult({ date: null, status: "PENDING" })).toBe("Pending: no date yet");
    expect(thresholdResult({ date: null, status: "PRE_LAUNCH" })).toBe("Pre-launch: no date yet");
    expect(thresholdResult({ date: "2027-01-15", status: "PASS" })).toBe("Pass");
    expect(thresholdResult({ date: "2027-01-15", status: "MISS" })).toBe("Miss");
  });

  test("day rows: 7-day average over the day and up to six earlier days, with the day-void rate", () => {
    const days = Array.from({ length: 8 }, (_, i) => ({
      date: `2026-12-0${i + 1}`,
      active: (i + 1) * 2,
    }));
    const out = dayRows({
      activeMarketsByDay: [...days].reverse(),
      safety: { ...emptySafety, dayVoidRate: [{ date: "2026-12-02", rate: 0.125 }] },
    });
    expect(out.map((d) => d.date)[0]).toBe("2026-12-01");
    expect(out[0]?.avg7).toBe(2);
    expect(out[1]?.avg7).toBe(3);
    expect(out[7]?.avg7).toBe((4 + 6 + 8 + 10 + 12 + 14 + 16) / 7);
    expect(out[0]?.dayVoidRate).toBeNull();
    expect(out[1]?.dayVoidRate).toBe(0.125);
    expect(rateText(0.125)).toBe("12.50%");
  });

  test("amounts of a small launch keep their cents", () => {
    expect(thresholdFigure("cumulativeVolume", "12340000")).toBe("12.34 USDC");
    const [, loss] = safetyRows({
      ...emptySafety,
      voidLossWindows: [{ from: "2026-12-28", budget: "9000000", loss: "1250000", over25: false }],
    });
    expect(loss?.[1]).toBe("1.25 USDC of 9 USDC from 2026-12-28");
  });

  test("safety stops", () => {
    const rows = safetyRows({
      ...emptySafety,
      threeDayRule: true,
      voidLossWindows: [
        { from: "2026-12-01", budget: "800000000", loss: "200000000", over25: false },
      ],
      alerts: { i1: 0, i2: 1, lateTrade: 2 },
      recomputeMismatches: 3,
    });
    expect(rows[0]?.[1]).toStartWith("On");
    expect(rows[1]?.[1]).toBe("200 USDC of 800 USDC from 2026-12-01");
    expect(rows.map((r) => r[1]).slice(2)).toEqual(["0", "1", "2", "3"]);
    const off = safetyRows(emptySafety);
    expect(off[0]?.[1]).toBe("Off");
    expect(off[1]?.[1]).toBe("None counted");
    expect(off.map((r) => r[1]).slice(2)).toEqual(["0", "0", "0", "0"]);
  });

  test("the safety stops are worded with the numbers of core's kill-criteria table (D43)", () => {
    const { dayVoids, voidLoss } = KILL_CRITERIA.safetyStops;
    const [voids, loss] = safetyRows({
      ...emptySafety,
      threeDayRule: true,
      voidLossWindows: [
        { from: "2026-12-01", budget: "800000000", loss: "201000000", over25: true },
      ],
    });
    expect(voids).toEqual([
      `${dayVoids.days}-day day-void rule (a tie does not count)`,
      `On: day voids above ${dayVoids.abovePct}% on ${dayVoids.days} consecutive trading days`,
    ]);
    expect(loss).toEqual([
      `Void loss over the latest ${voidLoss.days} trading days, of budgets`,
      `201 USDC of 800 USDC from 2026-12-01, above ${voidLoss.abovePct}%`,
    ]);
  });
});

const emptySafety: Stats["safety"] = {
  dayVoidRate: [],
  threeDayRule: false,
  voidLossWindows: [],
  alerts: {},
  recomputeMismatches: 0,
};

describe("settlement table", () => {
  const final: StatusSettlement = {
    token: "0x0000000000000000000000000000000000007001",
    tokenIsView: false,
    stockToken: "0x0000000000000000000000000000000000007001",
    ticker: "NVDA",
    date: "2026-11-24",
    final: true,
    dayVoid: "NONE",
    roundAgeAtBellSec: 600,
    proofLevel: 2,
    verifyOk: true,
    recomputeMatches: true,
    marketsFinal: true,
    flagsRead: false,
  };
  /** The table's body rows, each as the text of its cells. */
  const cells = (rows: StatusSettlement[]) =>
    [
      ...renderToStaticMarkup(createElement(SettlementTable, { rows })).matchAll(
        /<tr><td>.*?<\/tr>/g,
      ),
    ].map(([tr]) =>
      [...tr.matchAll(/<td>(.*?)<\/td>/g)].map((m) => (m[1] ?? "").replace(/<[^>]*>/g, "")),
    );

  test("a day nobody settled is a row that says so, with no age, proof or recompute", () => {
    const unsettled: StatusSettlement = {
      ...final,
      date: "2026-11-25",
      final: false,
      roundAgeAtBellSec: null,
      proofLevel: null,
      verifyOk: null,
      recomputeMatches: null,
      marketsFinal: false,
      flagsRead: false,
    };
    expect(cells([final, unsettled])).toEqual([
      ["2026-11-25", "NVDA", "—", "Not final", "None", "Not checked yet", "Not recomputed"],
      [
        "2026-11-24",
        "NVDA",
        "600 s (10 min)",
        "Final",
        "None",
        "Level 2, checked against the chain",
        "Matches the on-chain result",
      ],
    ]);
  });
});

describe("the settlement table claims no match that was not checked", () => {
  const row: StatusSettlement = {
    token: "0x0000000000000000000000000000000000007001",
    tokenIsView: false,
    stockToken: "0x0000000000000000000000000000000000007001",
    ticker: "NVDA",
    date: "2026-11-24",
    final: true,
    dayVoid: "NONE",
    roundAgeAtBellSec: 600,
    proofLevel: 2,
    verifyOk: true,
    recomputeMatches: true,
    marketsFinal: true,
    flagsRead: false,
  };
  const recompute = (over: Partial<StatusSettlement>) =>
    [
      ...renderToStaticMarkup(
        createElement(SettlementTable, { rows: [{ ...row, ...over }] }),
      ).matchAll(/<td>(.*?)<\/td>/g),
    ].at(-1)?.[1];

  test("while a market of the day still trades: not final yet; a difference is still said", () => {
    expect(recompute({})).toBe("Matches the on-chain result");
    expect(recompute({ marketsFinal: false })).toBe("Not final yet");
    expect(recompute({ marketsFinal: false, recomputeMatches: false })).toBe(
      "Differs from the on-chain result",
    );
  });

  test("a corporate-action or pause void whose flag nobody read is the record's word", () => {
    for (const dayVoid of ["CORP_ACTION", "ORACLE_PAUSED"] as const) {
      expect(recompute({ dayVoid })).toBe("The record&#x27;s word, not read from the chain");
      expect(recompute({ dayVoid, flagsRead: true })).toBe("Matches the on-chain result");
      expect(recompute({ dayVoid, recomputeMatches: false })).toContain("Differs");
    }
    expect(recompute({ dayVoid: "STALE" })).toBe("Matches the on-chain result");
  });
});

describe("settlement routes", () => {
  test("paths round-trip", () => {
    expect(settlementPath("NVDA", "2026-11-25")).toBe("/settlements/nvda/2026-11-25");
    expect(parseSettlementRoute("/settlements/nvda/2026-11-25")).toEqual(["NVDA", "2026-11-25"]);
    expect(parseSettlementRoute("/settlements/NVDA/2026-11-25/?x#y")).toEqual([
      "NVDA",
      "2026-11-25",
    ]);
  });

  test("malformed links are refused", () => {
    expect(parseSettlementRoute("/settlements/nvda/25-11-2026")).toBeNull();
    expect(parseSettlementRoute("/settlements/nv%2fda/2026-11-25")).toBeNull();
    expect(parseSettlementRoute("/settlements")).toBeNull();
  });

  const row = (ticker: string | null, date: string, final: boolean) =>
    ({ ticker, date, final }) as StatusSettlement;

  test("the default day is the token's newest final day, never one that waits for settlement", () => {
    const rows = [
      row("NVDA", "2026-11-24", true),
      row("NVDA", "2026-11-27", false),
      row("NVDA", "2026-11-25", true),
      row("TSLA", "2026-11-27", true),
      row(null, "2026-11-30", true),
    ];
    expect(latestFinalDay(rows, "NVDA")).toBe("2026-11-25");
    // One token's close can be final before another's on the same day.
    expect(latestFinalDay(rows, "TSLA")).toBe("2026-11-27");
    expect(latestFinalDay(rows, "SPY")).toBeNull();
  });

  test("no final day: no default", () => {
    expect(latestFinalDay([row("NVDA", "2026-11-27", false)], "NVDA")).toBeNull();
    expect(latestFinalDay([], "NVDA")).toBeNull();
  });
});
