// Status and stats wording (spec §9.1, §9.2): pure helpers for the status, stats and settlement views.
import { formatEther } from "viem";
import type { AlertRow, Stats, StatsDay, Threshold } from "./api/types.ts";
import { bpsToPct, formatUsdg } from "./format.ts";

export const SEVERITY_TEXT: Readonly<Record<AlertRow["severity"], string>> = {
  critical: "Critical",
  warn: "Warning",
  info: "Info",
};
const SEVERITY_RANK: Readonly<Record<AlertRow["severity"], number>> = {
  critical: 0,
  warn: 1,
  info: 2,
};

/** Critical first, then warnings, then info; the most recent first inside each. */
export function sortAlerts(rows: readonly AlertRow[]): AlertRow[] {
  return [...rows].sort(
    (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || b.lastSeen - a.lastSeen,
  );
}

export function lagText(blocks: number, seconds: number): string {
  return `${blocks.toLocaleString("en-US")} ${blocks === 1 ? "block" : "blocks"} (${seconds.toLocaleString("en-US")} s)`;
}

/** Wei as ETH with up to 6 decimals, trailing zeros dropped. */
export function ethText(wei: string): string {
  const [whole = "0", frac = ""] = formatEther(BigInt(wei)).split(".");
  const f = frac.slice(0, 6).replace(/0+$/, "");
  return `${whole}${f ? `.${f}` : ""} ETH`;
}

export function relayStateText(r: { enabled: boolean; paused: boolean }): string {
  if (!r.enabled) return "Off";
  return r.paused ? "Paused" : "On";
}

export const USDG_MODE_TEXT: Readonly<Record<"eip3009" | "permit2", string>> = {
  eip3009: "EIP-3009 authorization",
  permit2: "Permit2",
};

export const GEOFENCE_TEXT: Readonly<Record<"off" | "header" | "strict", string>> = {
  off: "Off",
  header: "Header",
  strict: "Strict",
};

export const PRE_LAUNCH = "Pre-launch: counted from the first indexed block.";

export const THRESHOLD_NAME: Readonly<Record<Threshold["name"], string>> = {
  uniqueWallets: "Unique trading wallets",
  cumulativeVolume: "Cumulative volume",
  activeMarkets7d: "Active markets per day, 7-day average",
};

/** Volume figures are USDG base units; counts and averages are shown as the API sends them. */
export function thresholdFigure(name: Threshold["name"], v: string): string {
  if (name === "cumulativeVolume" && /^[0-9]+$/.test(v)) return formatUsdg(BigInt(v), 0);
  if (/^[0-9]+$/.test(v)) return BigInt(v).toLocaleString("en-US");
  return v;
}

export function thresholdResult(t: Pick<Threshold, "date" | "result">): string {
  if (t.result === "pass") return "Pass";
  if (t.result === "miss") return "Miss";
  return t.date ? `Pending until ${t.date}` : "Pending: no date yet";
}

/** Each day's active markets averaged over it and up to six earlier days in the list. */
export function withSevenDayAverage(days: readonly StatsDay[]): (StatsDay & { avg7: number })[] {
  const asc = [...days].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return asc.map((d, i) => {
    const window = asc.slice(Math.max(0, i - 6), i + 1);
    const avg7 = window.reduce((s, x) => s + x.activeMarkets, 0) / window.length;
    return { ...d, avg7 };
  });
}

export function safetyRows(s: Stats["safety"]): [string, string][] {
  return [
    [
      "3-day day-void rule",
      s.dayVoid3d ? "On: day voids above 10% on 3 consecutive trading days" : "Off",
    ],
    [
      "Void loss over 5 trading days, of budgets",
      s.voidLoss5dBps === null ? "None counted" : bpsToPct(s.voidLoss5dBps),
    ],
    ["I1 alerts (market cash below liability)", s.i1.toLocaleString("en-US")],
    ["I2 alerts (market balance below its books)", s.i2.toLocaleString("en-US")],
    ["I7 alerts (trade at or after the halt)", s.i7.toLocaleString("en-US")],
    ["Settlement recompute mismatches", s.recomputeMismatches.toLocaleString("en-US")],
  ];
}

export function settlementPath(ticker: string, date: string): string {
  return `/settlements/${encodeURIComponent(ticker.toLowerCase())}/${encodeURIComponent(date)}`;
}

/** `/settlements/<ticker>/<date>` → ["NVDA", "2026-11-25"], or null for a malformed link. */
export function parseSettlementRoute(route: string): [string, string] | null {
  const path = route.split(/[?#]/)[0] ?? "";
  const m = /^\/settlements\/([A-Za-z0-9.]{1,12})\/(\d{4}-\d{2}-\d{2})\/?$/.exec(path);
  return m?.[1] && m[2] ? [m[1].toUpperCase(), m[2]] : null;
}
