// Status and stats wording (spec §9.1, §9.2): pure helpers for the status, stats and settlement views.
import { KILL_CRITERIA } from "@closari/core";
import { formatEther } from "viem";
import type {
  AlertRow,
  Stats,
  Status,
  StatusSettlement,
  Threshold,
  ThresholdMetric,
} from "./api/types.ts";
import { formatUsdg } from "./format.ts";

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
    (a, b) =>
      (SEVERITY_RANK[a.severity] ?? 3) - (SEVERITY_RANK[b.severity] ?? 3) ||
      b.lastSeen - a.lastSeen,
  );
}

/** The indexer's lag; the API sends null before it has a cursor or a head. */
export function lagText(blocks: number | null, seconds: number | null): string {
  if (blocks === null) return "Not known yet";
  const b = `${blocks.toLocaleString("en-US")} ${blocks === 1 ? "block" : "blocks"}`;
  return seconds === null ? b : `${b} (${seconds.toLocaleString("en-US")} s)`;
}

/** A block number, or "Not known yet" while the API sends null. */
export function blockText(n: number | null): string {
  return n === null ? "Not known yet" : n.toLocaleString("en-US");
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

export const USDG_MODE_TEXT: Readonly<Record<Status["usdg"]["mode"], string>> = {
  eip3009: "EIP-3009 authorization",
  permit2: "Permit2",
  unknown: "Not probed yet",
};

export const GEOFENCE_TEXT: Readonly<Record<"off" | "header" | "strict", string>> = {
  off: "Off",
  header: "Header",
  strict: "Strict",
};

export const PRE_LAUNCH = "Pre-launch: counted from the first indexed block.";

/** Whole USDC without decimals, any other amount with two: a market of the launch holds 2 USDC. */
export const statUsdg = (base: bigint): string =>
  formatUsdg(base, base % 1_000_000n === 0n ? 0 : 2);

export const THRESHOLD_NAME: Readonly<Record<ThresholdMetric, string>> = {
  uniqueWallets: "Unique trading wallets",
  cumulativeVolume: "Cumulative volume",
  activeMarkets7dAvg: "Active markets per day, 7-day average",
};

/** Volume figures are USDC base units; counts and averages are shown as the API sends them. */
export function thresholdFigure(metric: string, v: string | number | null): string {
  if (v === null) return "—";
  const t = String(v);
  if (metric === "cumulativeVolume" && /^[0-9]+$/.test(t)) return statUsdg(BigInt(t));
  if (/^[0-9]+$/.test(t)) return BigInt(t).toLocaleString("en-US");
  if (/^[0-9]+\.[0-9]+$/.test(t)) return Number(t).toFixed(1);
  return t;
}

export function thresholdResult(t: Pick<Threshold, "date" | "status">): string {
  if (t.status === "PASS") return "Pass";
  if (t.status === "MISS") return "Miss";
  if (t.status === "PRE_LAUNCH") return "Pre-launch: no date yet";
  return t.date ? `Pending until ${t.date}` : "Pending: no date yet";
}

export type DayRow = { date: string; active: number; avg7: number; dayVoidRate: number | null };

/**
 * One row per trading day, oldest first: active markets, their average over the day and up to six
 * earlier days in the list (the API's 7-day rule), and the day-void rate when the API counted one.
 */
export function dayRows(s: Pick<Stats, "activeMarketsByDay" | "safety">): DayRow[] {
  const asc = [...s.activeMarketsByDay].sort((a, b) =>
    a.date < b.date ? -1 : a.date > b.date ? 1 : 0,
  );
  const rates = new Map(s.safety.dayVoidRate.map((d) => [d.date, d.rate]));
  return asc.map((d, i) => {
    const window = asc.slice(Math.max(0, i - 6), i + 1);
    const avg7 = window.reduce((sum, x) => sum + x.active, 0) / window.length;
    return { date: d.date, active: d.active, avg7, dayVoidRate: rates.get(d.date) ?? null };
  });
}

/** A rate (0..1) as a percentage with two decimals. */
export function rateText(rate: number): string {
  return `${(rate * 100).toFixed(2)}%`;
}

const count = (n: number | undefined) => (n ?? 0).toLocaleString("en-US");

/** The two stops are worded with the numbers the API evaluates them by (core's KILL_CRITERIA). */
export function safetyRows(s: Stats["safety"]): [string, string][] {
  const { dayVoids, voidLoss } = KILL_CRITERIA.safetyStops;
  const last = s.voidLossWindows[s.voidLossWindows.length - 1];
  const loss =
    last === undefined || BigInt(last.budget) === 0n
      ? "None counted"
      : `${statUsdg(BigInt(last.loss))} of ${statUsdg(BigInt(last.budget))} from ${last.from}${last.over25 ? `, above ${voidLoss.abovePct}%` : ""}`;
  return [
    [
      `${dayVoids.days}-day day-void rule (a tie does not count)`,
      s.threeDayRule
        ? `On: day voids above ${dayVoids.abovePct}% on ${dayVoids.days} consecutive trading days`
        : "Off",
    ],
    [`Void loss over the latest ${voidLoss.days} trading days, of budgets`, loss],
    ["I1 alerts (market cash below liability)", count(s.alerts.i1)],
    ["I2 alerts (market balance below its books)", count(s.alerts.i2)],
    ["Late-trade alerts (trade after trading ended)", count(s.alerts.lateTrade)],
    ["Settlement recompute mismatches", count(s.recomputeMismatches)],
  ];
}

/** The token's newest day with a final close: /v1/status also lists days that still wait for their settlement. */
export function latestFinalDay(rows: readonly StatusSettlement[], ticker: string): string | null {
  return rows.reduce<string | null>(
    (m, s) => (s.final && s.ticker === ticker && (m === null || s.date > m) ? s.date : m),
    null,
  );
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
