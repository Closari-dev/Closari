// Pure helpers for the live terminal (app/LiveDesk.tsx and its parts). No React, no DOM.
import type { Address } from "viem";
import { ApiError, errorText } from "./api/client.ts";
import type { ApiMarket, ApiTrade, HistoryPoint, MarketState, StreamMessage } from "./api/types.ts";
import { formatShares, formatUsdg, MINUS, WAD } from "./format.ts";
import { type Format, LEVELS, pickMarket } from "./markets.ts";
import { GuardError } from "./tx/guard.ts";
import { clampSlippage, SLIPPAGE_DEFAULT_BPS } from "./tx/order.ts";
import { TxError } from "./tx/send.ts";

export const FORMATS: readonly Format[] = ["Strike", "Range", "Up/down"];
export const DEFAULT_TICKER = "NVDA";
const DEFAULT_LEVEL = 100;

export type Selection = {
  ticker: string;
  format: Format;
  level: number | null;
  address: Address | null;
  outcome: number | null;
};

/** `/terminal/<ticker>?format=&level=&market=&outcome=` → the selection. Bad values fall back. */
export function parseSelection(route: string): Selection {
  const url = new URL(route, "http://localhost");
  const ticker = (url.pathname.split("/")[2] ?? "").toUpperCase() || DEFAULT_TICKER;
  const f = url.searchParams.get("format");
  const format = FORMATS.find((x) => x === f) ?? "Strike";
  const lv = Number(url.searchParams.get("level"));
  const level = format === "Strike" && LEVELS.includes(lv) ? lv : null;
  const m = url.searchParams.get("market");
  const address = m !== null && /^0x[0-9a-fA-F]{40}$/.test(m) ? (m as Address) : null;
  const o = url.searchParams.get("outcome");
  const outcome = o !== null && /^[0-9]{1,2}$/.test(o) ? Number(o) : null;
  return { ticker, format, level, address, outcome };
}

export function terminalPath(
  ticker: string,
  q: { format?: Format; level?: number | null; market?: Address | null } = {},
): string {
  const p = new URLSearchParams();
  if (q.format && q.format !== "Strike") p.set("format", q.format);
  if (q.format === "Strike" && q.level != null && q.level !== DEFAULT_LEVEL) {
    p.set("level", String(q.level));
  }
  if (q.market) p.set("market", q.market);
  const s = p.toString();
  return `/terminal/${ticker.toLowerCase()}${s ? `?${s}` : ""}`;
}

/** One trading date: the earliest in a TRADING list, the latest in a full list. */
export function marketsOfDay(list: ApiMarket[], which: "earliest" | "latest"): ApiMarket[] {
  const dates = [...new Set(list.map((m) => m.date))].sort();
  const date = which === "earliest" ? dates[0] : dates[dates.length - 1];
  return date === undefined ? [] : list.filter((m) => m.date === date);
}

/** Tickers in the list, in the order of `known` first, then the rest alphabetically. */
export function railTickers(list: ApiMarket[], known: readonly string[]): string[] {
  const set = [...new Set(list.map((m) => m.ticker))];
  const rank = (t: string) => {
    const i = known.indexOf(t);
    return i < 0 ? known.length : i;
  };
  return set.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/** The outcome a fresh view starts on: the middle bucket for Range, else the first outcome. */
export function defaultOutcome(kind: ApiMarket["kind"], n: number): number {
  return kind === "RANGE" ? Math.floor(n / 2) : 0;
}

/** A ticker's reference market for a format: +1% strike, the Range or the Up/down market. */
export function referenceMarket(list: ApiMarket[], ticker: string, format: Format) {
  return pickMarket(list, { ticker, format, level: null, address: null });
}

/** Strike: Yes; Range: the middle bucket; Up/down: Up. */
export function referencePrice(m: ApiMarket): bigint | null {
  const p = m.pricesWad[defaultOutcome(m.kind, m.pricesWad.length)];
  return p === undefined ? null : BigInt(p);
}

export type Period = "1H" | "3H" | "Session";
export const PERIODS: readonly Period[] = ["1H", "3H", "Session"];

/** 1H and 3H: 1-minute bars back from the block time; Session: 5-minute bars from the open. */
export function historyQuery(
  period: Period,
  blockTs: number | null,
  openTs: number,
): { interval: "1m" | "5m"; from: number } {
  if (period === "Session" || blockTs === null) {
    return { interval: period === "Session" ? "5m" : "1m", from: openTs };
  }
  return { interval: "1m", from: blockTs - (period === "1H" ? 3_600 : 10_800) };
}

export type Point = { ts: number; value: number };

/** WAD → a display fraction (0..1). Display only: never used for amounts. */
export function wadToFraction(wad: bigint): number {
  return Number(wad / 10n ** 12n) / 1e6;
}

/** History rows → the selected outcome's points, oldest first. */
export function toPoints(history: HistoryPoint[], outcome: number): Point[] {
  const out: Point[] = [];
  for (const h of history) {
    const w = h.pricesWad[outcome];
    if (w !== undefined) out.push({ ts: h.ts, value: wadToFraction(BigInt(w)) });
  }
  return out.sort((a, b) => a.ts - b.ts);
}

/** Ends a non-empty series at the live price; an empty series stays empty ("No trades yet"). */
export function withLive(points: Point[], live: Point | null): Point[] {
  const last = points[points.length - 1];
  if (!last || !live || live.ts <= last.ts) return points;
  return [...points, live];
}

export const NETWORK = "network";
export const NOT_TRADING = "This market is not trading.";
export const HALTED = "Trading has halted for this market.";
export const AWAITING_OPEN = "This up/down market opens once its opening price is recorded.";
export const GEO_BUY = "New positions are not available from your region.";
export const BAD_SHARES = "Enter 1–1,000,000 whole shares.";
export const CONTRACTS_LOADING = "Reading contract addresses from the network…";
export const CONTRACTS_ERROR = "Contract addresses could not be read from the network.";
export const POSITIONS_LOADING = "Reading your positions…";

export type ReasonInput = {
  side: "buy" | "sell";
  /** Connected and on the configured chain. */
  walletReady: boolean;
  contracts: "ready" | "loading" | "error";
  geoAllowsBuy: boolean;
  state: MarketState;
  blockTs: number | null;
  haltTs: number;
  awaitingOpen: boolean;
  /** Parsed whole shares in base units; null when the input is not valid. */
  shares: bigint | null;
  quoteError: unknown;
  /** Shares held in this outcome; null while unknown. */
  held: bigint | null;
};

/**
 * The first reason the order cannot go ahead, or null. NETWORK means "show NetworkGuard".
 * Order (spec §6): wallet and chain, geo (buys), state, halt, awaiting open, input, quote, holding.
 */
export function ticketReason(i: ReasonInput): string | null {
  if (!i.walletReady) return NETWORK;
  if (i.contracts === "error") return CONTRACTS_ERROR;
  if (i.contracts === "loading") return CONTRACTS_LOADING;
  if (i.side === "buy" && !i.geoAllowsBuy) return GEO_BUY;
  if (i.state !== "TRADING") return NOT_TRADING;
  if (i.blockTs !== null && i.blockTs >= i.haltTs) return HALTED;
  if (i.awaitingOpen) return AWAITING_OPEN;
  if (i.shares === null) return BAD_SHARES;
  if (i.quoteError) return errorText(i.quoteError);
  if (i.side === "sell") {
    if (i.held === null) return POSITIONS_LOADING;
    if (i.shares > i.held) return `You hold ${formatShares(i.held)} shares of this outcome.`;
  }
  return null;
}

/** fee as a percentage of gross, two decimals, rounded half up. */
export function feeShare(fee: bigint, gross: bigint): string {
  if (gross <= 0n) return "0.00%";
  const hundredths = (fee * 10_000n * 2n + gross) / (2n * gross); // % × 100
  const s = hundredths.toString().padStart(3, "0");
  return `${s.slice(0, -2)}.${s.slice(-2)}%`;
}

/** The value of `shares` at a WAD mark, in USDG base units. */
export function markValue(shares: bigint, markWad: bigint): bigint {
  return (shares * markWad) / WAD;
}

/** The liquidity parameter b as a share count: bWad / 10^12 gives 6-decimal base units. */
export function bAsShares(bWad: string): string {
  return formatShares(BigInt(bWad) / 10n ** 12n);
}

/** Cash moved by a fill, signed from the trader's side: a buy pays gross + fee, a sell gets gross − fee. */
export function tradeCash(t: Pick<ApiTrade, "isBuy" | "gross" | "fee">): string {
  const gross = BigInt(t.gross);
  const fee = BigInt(t.fee);
  if (t.isBuy) return `${MINUS}${formatUsdg(gross + fee)}`;
  return `+${formatUsdg(gross - fee)}`;
}

export function tradeFromMessage(m: Extract<StreamMessage, { type: "trade" }>): ApiTrade {
  return {
    block: m.block,
    ts: m.ts,
    tx: m.tx,
    logIndex: m.logIndex,
    owner: m.owner,
    outcome: m.outcome,
    isBuy: m.isBuy,
    shares: m.shares,
    gross: m.gross,
    fee: m.fee,
    builder: m.builder,
    pricesWad: m.pricesWad,
  };
}

/** Newest first, one row per (tx, logIndex), at most `limit`. */
export function mergeTrades(a: ApiTrade[], b: ApiTrade[], limit = 50): ApiTrade[] {
  const seen = new Set<string>();
  const out: ApiTrade[] = [];
  for (const t of [...a, ...b]) {
    const k = `${t.tx.toLowerCase()}:${t.logIndex}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  out.sort((x, y) => y.block - x.block || y.logIndex - x.logIndex);
  return out.slice(0, limit);
}

/** "Halted", "Resolved: <label>", "Voided: <reason>", or null while trading. */
export function stateBadge(
  v: {
    state: MarketState;
    winner: number | null;
    voidReason: string | null;
    haltTs: number;
    labels: string[];
  },
  blockTs: number | null,
): string | null {
  if (v.state === "RESOLVED") {
    const label = v.winner === null ? null : (v.labels[v.winner] ?? `Outcome ${v.winner + 1}`);
    return `Resolved: ${label ?? "pending"}`;
  }
  if (v.state === "VOIDED") return `Voided: ${v.voidReason ?? "no reason given"}`;
  if (blockTs !== null && blockTs >= v.haltTs) return "Halted";
  return null;
}

/** Elapsed share of the session (0..1) at the block time. */
export function sessionProgress(blockTs: number | null, openTs: number, closeTs: number): number {
  if (blockTs === null || closeTs <= openTs) return 0;
  return Math.min(1, Math.max(0, (blockTs - openTs) / (closeTs - openTs)));
}

export const SLIPPAGE_KEY = "closari.slippage.bps";

export function readSlippage(storage: Pick<Storage, "getItem"> | null): number {
  try {
    const v = storage?.getItem(SLIPPAGE_KEY);
    if (v === null || v === undefined || v.trim() === "") return SLIPPAGE_DEFAULT_BPS;
    return clampSlippage(Number(v));
  } catch {
    return SLIPPAGE_DEFAULT_BPS;
  }
}

/** The input clamped to 10–500 bps, an integer; empty or non-numeric input gives the default. */
export function slippageFromInput(raw: string): number {
  return clampSlippage(raw.trim() === "" ? Number.NaN : Number(raw));
}

export function saveSlippage(storage: Pick<Storage, "setItem"> | null, bps: number): void {
  try {
    storage?.setItem(SLIPPAGE_KEY, String(clampSlippage(bps)));
  } catch {
    // storage unavailable: the value lives for this page only
  }
}

export const UNCONFIRMED_TEXT =
  "The relay's transaction is not confirmed yet. Check it before trying again.";
export const NOT_FILLED_TEXT = "The relay's transaction did not fill this order.";
export const SIGNED_EXPIRED_TEXT = "This signed order has expired. Review a new quote.";

/** The sentence for a RelayRefused code (B39, B41). */
export function refusalText(code: string): string {
  if (code === "UNCONFIRMED") return UNCONFIRMED_TEXT;
  if (code === "NOT_FILLED") return NOT_FILLED_TEXT;
  return errorText(new ApiError(code as ApiError["code"], 0, ""));
}

/** A signed order can still be sent from the wallet while the block time is before its deadline. */
export function signedOrderOpen(blockTs: number | null, deadline: bigint): boolean {
  return blockTs !== null && BigInt(blockTs) < deadline;
}

/** Checks that compared the API's order or typed data: fixed wording; the flows' own sentences otherwise. */
export function guardText(e: GuardError): string {
  if (e.check.startsWith("typed.") || e.message.startsWith("Refused:")) {
    return `The order did not match the API's data (check: ${e.check}). Nothing was signed or sent.`;
  }
  return e.message;
}

/** Any failure from buy, sell or sendSignedBuy (other than RelayRefused) → one sentence. */
export function flowErrorText(e: unknown): string {
  if (e instanceof GuardError) return guardText(e);
  if (e instanceof TxError) return e.kind === "cancelled" ? "Cancelled in the wallet" : e.message;
  if (e instanceof ApiError) return errorText(e);
  return "The request could not be completed.";
}
