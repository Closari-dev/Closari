import { describe, expect, test } from "bun:test";
import type { AlertRow, StatsDay } from "../../src/live/api/types.ts";
import {
  ethText,
  lagText,
  PRE_LAUNCH,
  parseSettlementRoute,
  relayStateText,
  SEVERITY_TEXT,
  safetyRows,
  settlementPath,
  sortAlerts,
  thresholdFigure,
  thresholdResult,
  withSevenDayAverage,
} from "../../src/live/records.ts";

describe("status wording", () => {
  test("lag reads N blocks (M s)", () => {
    expect(lagText(12, 30)).toBe("12 blocks (30 s)");
    expect(lagText(1, 2)).toBe("1 block (2 s)");
    expect(lagText(1200, 3000)).toBe("1,200 blocks (3,000 s)");
  });

  test("severity is a word for each level", () => {
    expect(SEVERITY_TEXT).toEqual({ critical: "Critical", warn: "Warning", info: "Info" });
  });

  test("alerts sort critical first, then by last seen", () => {
    const a = (severity: AlertRow["severity"], lastSeen: number): AlertRow => ({
      code: `${severity}${lastSeen}`,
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
});

describe("stats wording", () => {
  test("the pre-launch banner", () => {
    expect(PRE_LAUNCH).toBe("Pre-launch: counted from the first indexed block.");
  });

  test("threshold figures and results", () => {
    expect(thresholdFigure("cumulativeVolume", "500000000000")).toBe("500,000 USDG");
    expect(thresholdFigure("uniqueWallets", "250")).toBe("250");
    expect(thresholdFigure("activeMarkets7d", "14.3")).toBe("14.3");
    expect(thresholdResult({ date: "2027-01-15", result: "pending" })).toBe(
      "Pending until 2027-01-15",
    );
    expect(thresholdResult({ date: null, result: "pending" })).toBe("Pending: no date yet");
    expect(thresholdResult({ date: "2027-01-15", result: "pass" })).toBe("Pass");
    expect(thresholdResult({ date: "2027-01-15", result: "miss" })).toBe("Miss");
  });

  test("7-day average over the day and up to six earlier days", () => {
    const day = (date: string, activeMarkets: number): StatsDay => ({
      date,
      uniqueWallets: 0,
      volume: "0",
      activeMarkets,
      dayVoidBps: null,
    });
    const days = Array.from({ length: 8 }, (_, i) => day(`2026-12-0${i + 1}`, (i + 1) * 2));
    const out = withSevenDayAverage([...days].reverse());
    expect(out.map((d) => d.date)[0]).toBe("2026-12-01");
    expect(out[0]?.avg7).toBe(2);
    expect(out[1]?.avg7).toBe(3);
    expect(out[7]?.avg7).toBe((4 + 6 + 8 + 10 + 12 + 14 + 16) / 7);
  });

  test("safety stops", () => {
    const rows = safetyRows({
      dayVoid3d: true,
      voidLoss5dBps: 1250,
      i1: 0,
      i2: 1,
      i7: 2,
      recomputeMismatches: 3,
    });
    expect(rows[0]?.[1]).toStartWith("On");
    expect(rows[1]?.[1]).toBe("12.50%");
    expect(rows.map((r) => r[1]).slice(2)).toEqual(["0", "1", "2", "3"]);
    expect(safetyRows({ ...emptySafety, dayVoid3d: false })[0]?.[1]).toBe("Off");
  });
});

const emptySafety = {
  dayVoid3d: false,
  voidLoss5dBps: null,
  i1: 0,
  i2: 0,
  i7: 0,
  recomputeMismatches: 0,
};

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
});
