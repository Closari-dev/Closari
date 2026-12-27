// Pure helpers for the live terminal (app/LiveDesk.tsx and its parts). No React, no DOM.
import type { Address, Hex } from "viem";
import { type ApiClient, ApiError, errorText, listMarkets, MARKETS_PAGE } from "./api/client.ts";
import {
  type ApiMarket,
  type ApiMarketDetail,
  type ApiTrade,
  ERROR_CODES,
  type History,
  type IntentStatus,
  type MarketState,
  type Quote,
  type StreamMessage,
} from "./api/types.ts";
import { isPutOff } from "./chain/patience.ts";
import { CHECKING, DIFFERS, type MarketCheck, UNREAD } from "./chain/settings.ts";
import { tradingEnded } from "./clock.ts";
import { formatShares, formatUsdg, MINUS, price8ToUsd, WAD } from "./format.ts";
import { GeoRefused } from "./geo.ts";
import {
  DEFAULT_LEVEL,
  FORMAT_OF,
  type Format,
  LINK_LEVELS,
  type MarketView,
  outcomeName,
  pickMarket,
  shownOf,
} from "./markets.ts";
import { tooLargeText } from "./size.ts";
import { Stopped } from "./tx/actions.ts";
import { type BuyInput, RelayRefused, type SellInput, type SignedBuy } from "./tx/flows.ts";
import { GuardError } from "./tx/guard.ts";
import { clampSlippage, maxTotalFor, minNetFor, SLIPPAGE_DEFAULT_BPS } from "./tx/order.ts";
import { NO_ANSWER_TEXT, TxError, UNKNOWN_TEXT } from "./tx/send.ts";

export const FORMATS: readonly Format[] = ["Strike", "Range"];
export const DEFAULT_TICKER = "NVDA";

export type Selection = {
  ticker: string;
  format: Format;
  level: number | null;
  address: Address | null;
  outcome: number | null;
  /** A trading day the link names; null: the day the desk picks. */
  date: string | null;
};

/** `/terminal/<ticker>?format=&level=&market=&outcome=&date=` → the selection. Bad values fall back.
 *  `outcome` is the on-chain outcome index (ABOVE 1 = Yes, RANGE ascending buckets),
 *  not a display position. */
export function parseSelection(route: string): Selection {
  const url = new URL(route, "http://localhost");
  const ticker = (url.pathname.split("/")[2] ?? "").toUpperCase() || DEFAULT_TICKER;
  const f = url.searchParams.get("format");
  const format = FORMATS.find((x) => x === f) ?? "Strike";
  const lv = Number(url.searchParams.get("level"));
  const asked = url.searchParams.has("level");
  const level = format === "Strike" && asked && LINK_LEVELS.includes(lv) ? lv : null;
  const m = url.searchParams.get("market");
  const address = m !== null && /^0x[0-9a-fA-F]{40}$/.test(m) ? (m as Address) : null;
  const o = url.searchParams.get("outcome");
  const outcome = o !== null && /^[0-9]{1,2}$/.test(o) ? Number(o) : null;
  const d = url.searchParams.get("date");
  const date = d !== null && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null;
  return { ticker, format, level, address, outcome, date };
}

export function terminalPath(
  ticker: string,
  q: {
    format?: Format;
    level?: number | null;
    market?: Address | null;
    date?: string | null;
  } = {},
): string {
  const p = new URLSearchParams();
  if (q.format && q.format !== "Strike") p.set("format", q.format);
  if (q.format === "Strike" && q.level != null && q.level !== DEFAULT_LEVEL) {
    p.set("level", String(q.level));
  }
  if (q.market) p.set("market", q.market);
  if (q.date) p.set("date", q.date);
  const s = p.toString();
  return `/terminal/${encodeURIComponent(ticker.toLowerCase())}${s ? `?${s}` : ""}`;
}

/** The paper terminal for a ticker (an API string: encoded as a path segment). */
export function paperPath(ticker: string): string {
  return `/paper/${encodeURIComponent(ticker.toLowerCase())}`;
}

/** One trading date: the earliest in a TRADING list, the latest in a full list. */
export function marketsOfDay(list: ApiMarket[], which: "earliest" | "latest"): ApiMarket[] {
  const dates = [...new Set(list.map((m) => m.date))].sort();
  const date = which === "earliest" ? dates[0] : dates[dates.length - 1];
  return date === undefined ? [] : list.filter((m) => m.date === date);
}

/**
 * Every market of the day the desk shows (B23): the earliest day that still trades, or the latest one when none does.
 * The day comes whole, so a market that ends keeps its row and its result while others of the day still trade. `shown`
 * is the date on screen: as long as it trades, one request reads it again. `wanted` is a day the link names: it is
 * shown whatever its state, unless it has no markets.
 */
export async function loadDay(
  api: Pick<ApiClient, "markets">,
  shown: string | null,
  wanted: string | null = null,
): Promise<ApiMarket[]> {
  if (wanted !== null) {
    const day = await listMarkets(api, { date: wanted });
    if (day.length > 0) return day;
  }
  if (shown !== null) {
    const day = await listMarkets(api, { date: shown });
    if (day.some((m) => m.state === "TRADING")) return day;
  }
  // Every page of the trading list: its earliest day can sit past the first page when later days are listed.
  const [trades] = marketsOfDay(await listMarkets(api, { state: "TRADING" }), "earliest");
  if (trades) return listMarkets(api, { date: trades.date });
  // Newest day first: the first page holds the latest day.
  return marketsOfDay((await api.markets({ limit: MARKETS_PAGE })).data, "latest");
}

/** The next trading day whose markets are already open, or null: the way on from a day whose trading has ended. */
export async function laterDay(
  api: Pick<ApiClient, "markets">,
  date: string,
  blockTs: number | null,
): Promise<{ date: string; tickers: string[] } | null> {
  const open = (await listMarkets(api, { state: "TRADING" })).filter(
    (m) => m.date > date && !tradingEnded(m, blockTs),
  );
  const day = marketsOfDay(open, "earliest");
  return day[0] ? { date: day[0].date, tickers: [...new Set(day.map((m) => m.ticker))] } : null;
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

/** The on-chain outcome a fresh view starts on: Yes (1) for Strike, the middle Range bucket. */
export function defaultOutcome(kind: ApiMarket["kind"], n: number): number {
  return kind === "RANGE" ? Math.floor(n / 2) : n > 1 ? 1 : 0;
}

/** A ticker's reference market for a format: the usual strike, or the nearest one that the day has; or the Range market.
 *  null when the day has no market of that format. */
export function referenceMarket(list: ApiMarket[], ticker: string, format: Format) {
  const m = pickMarket(list, { ticker, format, level: null, address: null });
  return m && FORMAT_OF[m.kind] === format ? m : null;
}

/** Strike: Yes; Range: the middle bucket. */
export function referencePrice(m: ApiMarket): bigint | null {
  const p = m.lastPricesWad[defaultOutcome(m.kind, m.outcomes)];
  return p === undefined ? null : BigInt(p);
}

/** What the desk patches onto a market from the stream: prices, and a final state. */
export type MarketPatch = {
  pricesWad?: string[];
  block?: number;
  state?: ApiMarket["state"];
  winner?: number | null;
  voidReason?: ApiMarket["voidReason"];
};

/**
 * The market the desk shows: the list row, overlaid with markets.get (its state and prices read at
 * the head) and then the stream's newer prices or final state. Prices land in `lastPricesWad`,
 * the field the view reads. The list is read again when a market ends and the detail is not, so a
 * row that is final replaces a detail read while the market traded.
 */
export function liveMarket(
  base: ApiMarket,
  detail: ApiMarketDetail | null,
  patch: MarketPatch,
): ApiMarket {
  const outdated = base.state !== "TRADING" && detail?.state === "TRADING";
  const { live, ...fields } = (outdated ? null : detail) ?? { live: null };
  const m: ApiMarket = { ...base, ...fields };
  if (live) {
    m.lastPricesWad = live.pricesWad;
    m.state = live.state;
  }
  if (patch.pricesWad) m.lastPricesWad = patch.pricesWad;
  if (patch.state !== undefined) m.state = patch.state;
  if (patch.winner !== undefined) m.winner = patch.winner;
  if (patch.voidReason !== undefined) m.voidReason = patch.voidReason;
  return m;
}

/** The Settlement tab's price. A voided market has none: it pays its void prices, whatever the day's price is. */
export function settlementPriceText(m: Pick<ApiMarket, "state" | "settlePrice8">): string {
  if (m.state === "VOIDED") return "None: the market voided";
  return m.settlePrice8 ? price8ToUsd(BigInt(m.settlePrice8)) : "Pending";
}

export type Period = "1H" | "3H" | "All";
export const PERIODS: readonly Period[] = ["1H", "3H", "All"];

/** The chart's last moment: the block time, but not past the end of trading. */
export const chartEnd = (blockTs: number | null, haltTs: number): number | null =>
  blockTs === null ? null : Math.min(blockTs, haltTs);

/** 1H and 3H: 1-minute bars back from the block time, or from the end of trading once it is past; All: 5-minute bars
 *  from the listing. A day's markets trade before its session opens, so the window never starts at `openTs`. */
export function historyQuery(
  period: Period,
  blockTs: number | null,
  m: { createdTs: number; haltTs: number },
): { interval: "1m" | "5m"; from: number } {
  const end = chartEnd(blockTs, m.haltTs);
  if (period === "All" || end === null) {
    return { interval: period === "All" ? "5m" : "1m", from: m.createdTs };
  }
  return { interval: "1m", from: Math.max(m.createdTs, end - (period === "1H" ? 3_600 : 10_800)) };
}

export type Point = { ts: number; value: number };

/** WAD → a display fraction (0..1). Display only: never used for amounts. */
export function wadToFraction(wad: bigint): number {
  return Number(wad / 10n ** 12n) / 1e6;
}

/** A bar of the history whose close came from the stream; `n` counts the page's messages, the latest one in the bar. */
export type LiveBar = { ts: number; n: number; pricesWad: string[] };
type Bars = History["points"] | readonly LiveBar[];

/** A trade from the stream, in the bar that the API will put it in. At most one entry per bar, so the list stays short. */
export function addToBars(
  bars: LiveBar[],
  t: { ts: number; pricesWad: string[] },
  interval: "1m" | "5m",
  n: number,
): LiveBar[] {
  const step = interval === "5m" ? 300 : 60;
  const bar = { ts: Math.floor(t.ts / step) * step, n, pricesWad: t.pricesWad };
  const last = bars[bars.length - 1];
  if (last && last.ts > bar.ts) return bars;
  return last?.ts === bar.ts ? [...bars.slice(0, -1), bar] : [...bars, bar];
}

/** The bars that a history asked for after message `n` does not hold: with a later trade, or past its end. */
export function barsAfter(bars: LiveBar[], points: History["points"], n: number): LiveBar[] {
  const end = points[points.length - 1]?.ts ?? 0;
  return bars.filter((b) => b.n > n || b.ts > end);
}

/** The history with the stream's bars in the place of its own. */
export function historyPoints(
  points: History["points"],
  bars: LiveBar[],
  outcome: number,
): Point[] {
  const live = new Set(bars.map((b) => b.ts));
  const read = toPoints(points, outcome).filter((p) => !live.has(p.ts));
  return [...read, ...toPoints(bars, outcome)].sort((a, b) => a.ts - b.ts);
}

/** History points → the selected outcome's points, oldest first: a trade's price, or a bucket's close. */
export function toPoints(points: Bars, outcome: number): Point[] {
  const out: Point[] = [];
  for (const h of points) {
    const w = "pricesWad" in h ? h.pricesWad[outcome] : h.close[outcome];
    if (typeof w === "string" && /^[0-9]+$/.test(w)) {
      out.push({ ts: h.ts, value: wadToFraction(BigInt(w)) });
    }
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
export const HALTED = "Trading has ended for this market.";
export const BAD_SHARES = "Enter a number of shares above 0, at most 1,000,000.";
export const CONTRACTS_LOADING = "Reading contract addresses from the network…";
export const CONTRACTS_ERROR =
  "Contract addresses could not be read from the network. This page asks again by itself.";
/** While an action waits for a node or the API that puts it off. */
export const NODE_BUSY = "The network does not answer yet. This page asks again by itself.";
export const NOT_CONNECTED = "Connect a wallet on the right network first.";

/** Why an action cannot start: only a wallet that is really missing is called missing. */
export function notReadyText(i: {
  onRightChain: boolean;
  contracts: unknown;
  contractsError: boolean;
}): string {
  if (!i.onRightChain || i.contracts) return NOT_CONNECTED;
  return i.contractsError ? CONTRACTS_ERROR : CONTRACTS_LOADING;
}
export const POSITIONS_LOADING = "Reading your positions…";
/** Beside a list from the API that may not hold the user's last transaction yet. */
export const SETTLING = "Your last transaction is on the chain. This list follows in a moment.";

/** The API asks for patience (429). The quote is asked for again soon, so this is never an error on the ticket. */
export const isLate = (e: unknown): boolean => e instanceof ApiError && e.code === "RATE_LIMITED";

/** The line under the quote. */
export function quoteNote(q: Pick<Quote, "block"> | null, late: boolean): string {
  if (q)
    return late
      ? `Quote at block ${q.block}, a little old. A new one is on its way.`
      : `Quote at block ${q.block}`;
  return late ? "The quote is late. It is on its way." : "Fetching a quote…";
}

export type ReasonInput = {
  side: "buy" | "sell";
  /** Connected and on the configured chain. */
  walletReady: boolean;
  contracts: "ready" | "loading" | "error";
  /** The market on the screen against its settings on the chain. */
  market: MarketCheck;
  /** Why the region policy refuses a buy; null when it does not. */
  geoBuy: string | null;
  state: MarketState;
  blockTs: number | null;
  haltTs: number;
  /** Parsed shares in base units; null when the input is not valid. */
  shares: bigint | null;
  /** The largest order that the market's prices allow. */
  largest: bigint;
  quoteError: unknown;
  /** Shares held in this outcome; null while unknown. */
  held: bigint | null;
};

/**
 * The first reason the order cannot go ahead, or null. NETWORK means "show NetworkGuard".
 * Order (spec §6): wallet and chain, geo (buys), state, halt, the chain's word about the market (buys), input,
 * holding, size, quote. Before all of them: a market that is not the one on the screen.
 */
export function ticketReason(i: ReasonInput): string | null {
  if (i.market === "differs") return DIFFERS;
  if (!i.walletReady) return NETWORK;
  if (i.contracts === "error") return CONTRACTS_ERROR;
  if (i.contracts === "loading") return CONTRACTS_LOADING;
  if (i.side === "buy" && i.geoBuy !== null) return i.geoBuy;
  if (i.state !== "TRADING") return NOT_TRADING;
  if (i.blockTs !== null && i.blockTs >= i.haltTs) return HALTED;
  if (i.side === "buy" && i.market !== "ok") return i.market === "loading" ? CHECKING : UNREAD;
  if (i.shares === null) return BAD_SHARES;
  if (i.side === "sell") {
    if (i.held === null) return POSITIONS_LOADING;
    if (i.shares > i.held) return `You hold ${formatShares(i.held)} shares of this outcome.`;
  }
  if (i.shares > i.largest) return tooLargeText(i.largest);
  if (i.quoteError && !isLate(i.quoteError)) return errorText(i.quoteError);
  return null;
}

/**
 * The API's latest block time as a quote answer shows it: the quote's `blockTs`, or the `haltTs` a MARKET_HALTED
 * refusal reports (the API's head is at or past it). null for any other answer.
 */
export function apiBlockTs(
  answer: { quote: Pick<Quote, "blockTs"> } | { error: unknown },
): number | null {
  if ("quote" in answer) return answer.quote.blockTs;
  const e = answer.error;
  if (!(e instanceof ApiError) || e.code !== "MARKET_HALTED") return null;
  const t = e.details?.haltTs;
  return typeof t === "number" && Number.isSafeInteger(t) ? t : null;
}

/** The later of two block times, either of which may be unknown. */
export function laterTs(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  return b === null || a >= b ? a : b;
}

/** The block time the ticket's halt check reads: the chain's latest block, else the API's until the first chain
 *  read arrives, so a halted market is reported without waiting for the RPC. */
export function ticketClock(chainTs: number | null, apiTs: number | null): number | null {
  return chainTs ?? apiTs;
}

/** The quoted outcome's price after the trade (the API sends every outcome's, computed off-chain). */
export function priceAfter(q: Pick<Quote, "priceAfterWad" | "outcome">): bigint | null {
  const v = q.priceAfterWad[q.outcome];
  return typeof v === "string" && /^[0-9]+$/.test(v) ? BigInt(v) : null;
}

/** fee as a percentage of gross, two decimals, rounded half up. */
export function feeShare(fee: bigint, gross: bigint): string {
  if (gross <= 0n) return "0.00%";
  const hundredths = (fee * 10_000n * 2n + gross) / (2n * gross); // % × 100
  const s = hundredths.toString().padStart(3, "0");
  return `${s.slice(0, -2)}.${s.slice(-2)}%`;
}

/** The value of `shares` at a WAD mark, in USDC base units. */
export function markValue(shares: bigint, markWad: bigint): bigint {
  return (shares * markWad) / WAD;
}

/**
 * A position's mark from its market (the API sends none): the latest price while trading (an
 * estimate), 1 or 0 once resolved, the void price once voided; null when it cannot be told.
 */
export function positionMark(
  m: Pick<ApiMarket, "state" | "winner" | "voidPricesWad" | "lastPricesWad">,
  outcome: number,
): { wad: bigint; estimate: boolean } | null {
  const big = (v: string | undefined) => (v !== undefined && /^[0-9]+$/.test(v) ? BigInt(v) : null);
  if (m.state === "RESOLVED") {
    return m.winner === null ? null : { wad: m.winner === outcome ? WAD : 0n, estimate: false };
  }
  if (m.state === "VOIDED") {
    const v = big(m.voidPricesWad[outcome]);
    return v === null ? null : { wad: v, estimate: false };
  }
  const v = big(m.lastPricesWad[outcome]);
  return v === null ? null : { wad: v, estimate: true };
}

/** The liquidity parameter b as a share count: bWad / 10^12 gives 6-decimal base units. */
export function bAsShares(bWad: string): string {
  return formatShares(BigInt(bWad) / 10n ** 12n);
}

/** Cash moved by a fill, signed from the trader's side: a buy pays gross + fee, a sell gets gross − fee. */
export function tradeCash(t: Pick<ApiTrade, "side" | "gross" | "fee">): string {
  const gross = BigInt(t.gross);
  const fee = BigInt(t.fee);
  if (t.side === "BUY") return `${MINUS}${formatUsdg(gross + fee)}`;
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
    side: m.isBuy ? "BUY" : "SELL",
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

export const ENDED = "Trading ended";
/** "Trading ended", "Resolved: <label>", "Voided: <reason>", or null while trading. */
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
  return tradingEnded(v, blockTs) ? ENDED : null;
}

/** The settlement panel's heading. Trading ends hours before the close, and a day settles five minutes after it at
 *  the earliest (settlement spec §4.3), so a market waits for the close and then for the result. */
export function settlementHeading(
  v: Parameters<typeof stateBadge>[0] & { closeTs: number },
  blockTs: number | null,
): string {
  const badge = stateBadge(v, blockTs);
  if (badge !== ENDED) return badge ?? "Trading";
  return blockTs !== null && blockTs >= v.closeTs
    ? "Closed, waiting for the result"
    : "Trading ended, waiting for the close";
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

/** The least order that the relayer sends, when this one is under it; null otherwise. It goes from the wallet then. */
export function tooSmallToRelay(
  gross: string,
  relay: { minGross?: string } | undefined,
): bigint | null {
  const least = BigInt(relay?.minGross ?? "0"); // an API older than the site does not say
  return BigInt(gross) < least ? least : null;
}

/**
 * The review's path line for a relayed buy. Gas-free only when USDC signs with EIP-3009: in Permit2
 * mode (or before the API has probed USDC) an exact Permit2 approval may be sent from the wallet first.
 */
export function relayPathText(usdgMode: "eip3009" | "permit2" | "unknown" | null): string {
  if (usdgMode === "eip3009") return "Signed order, sent by the Closari relayer: no gas from you";
  return "Signed order, sent by the Closari relayer. If USDC first needs a Permit2 approval, your wallet sends it and shows its network fee.";
}

export const UNCONFIRMED_TEXT =
  "The relay's transaction is not confirmed yet. Check it before trying again.";
export const NOT_FILLED_TEXT = "The relay's transaction did not fill this order.";
export const SIGNED_EXPIRED_TEXT = "This signed order has expired. Review a new quote.";

/** The sentence for a RelayRefused code (B39, B41). */
export function refusalText(code: string, details?: Record<string, unknown>): string {
  if (code === "UNCONFIRMED") return UNCONFIRMED_TEXT;
  if (code === "NOT_FILLED") return NOT_FILLED_TEXT;
  return errorText(new ApiError(code as ApiError["code"], 0, "", details));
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
  if (e instanceof GeoRefused || e instanceof Stopped) return e.message;
  if (e instanceof GuardError) return guardText(e);
  if (e instanceof TxError) return e.kind === "cancelled" ? "Cancelled in the wallet" : e.message;
  if (e instanceof ApiError) return errorText(e);
  if (isPutOff(e)) return NO_ANSWER_TEXT;
  return "The request could not be completed.";
}

/** A position's outcome label from its kind alone (Range bucket edges need the market itself). */
export function positionLabel(kind: ApiMarket["kind"], outcome: number): string {
  return outcomeName(kind, outcome);
}

/** The ticket's choice as sent to the API quote: `outcome` is the on-chain index from `outcomePicks`. */
export function quoteRequest(i: {
  outcome: number;
  shares: bigint;
  side: "buy" | "sell";
  account: Address | null;
}): { outcome: number; shares: bigint; side: "buy" | "sell"; account: Address | undefined } {
  return { outcome: i.outcome, shares: i.shares, side: i.side, account: i.account ?? undefined };
}

type Reviewed = {
  outcome: number;
  shares: bigint;
  quote: Pick<Quote, "total">;
  slippageBps: number;
};

export const PAST_LIMIT = "The price has moved past your limit. Review a new quote.";

/** The most that a reviewed buy pays, or the least that a sell brings: from the quote on the ticket, as in the flows. */
export function reviewLimit(side: "buy" | "sell", r: Pick<Reviewed, "quote" | "slippageBps">) {
  const total = BigInt(r.quote.total);
  return side === "buy" ? maxTotalFor(total, r.slippageBps) : minNetFor(total, r.slippageBps);
}

/** What a buyer gets on a tie: the opening price of each share, whatever was paid for it. */
export function tieText(o: { shares: bigint; averageWad: bigint; openingWad: bigint }): string {
  const each = (wad: bigint) => formatUsdg(wad / 10n ** 12n);
  const pays = `If it is a tie, you get about ${each(o.openingWad)} a share, ${formatUsdg(markValue(o.shares, o.openingWad))} for this order, and the fee back.`;
  return o.averageWad > o.openingWad
    ? `${pays} That is less than the ${each(o.averageWad)} a share that you pay.`
    : pays;
}

/** Whether a newer quote's total no longer fits the limit. */
export const pastLimit = (side: "buy" | "sell", total: bigint, limit: bigint): boolean =>
  side === "buy" ? total > limit : total < limit;

/** A reviewed buy → the flow input; the outcome stays the on-chain index the ticket picked. */
export function buyInput(view: MarketView, r: Reviewed, relayAllowed: boolean): BuyInput {
  return {
    market: view.address,
    shown: shownOf(view),
    outcome: r.outcome,
    shares: r.shares,
    quotedTotal: BigInt(r.quote.total),
    slippageBps: r.slippageBps,
    haltTs: view.haltTs,
    relayAllowed,
  };
}

/** A reviewed sell → the flow input (the quote's total is the net proceeds). */
export function sellInput(view: MarketView, r: Reviewed): SellInput {
  return {
    market: view.address,
    shown: shownOf(view),
    outcome: r.outcome,
    shares: r.shares,
    quotedNet: BigInt(r.quote.total),
    slippageBps: r.slippageBps,
    haltTs: view.haltTs,
  };
}

/** Range positions on markets outside `day`: their bucket labels need the market's own edges. */
export function rangeLookups(
  positions: readonly { market: Address; kind: ApiMarket["kind"]; shares: string }[],
  day: readonly ApiMarket[],
): Address[] {
  const listed = new Set(day.map((m) => m.address.toLowerCase()));
  const out = new Set<Address>();
  for (const p of positions) {
    if (p.kind === "RANGE" && BigInt(p.shares) > 0n && !listed.has(p.market.toLowerCase())) {
      out.add(p.market);
    }
  }
  return [...out].sort();
}

/**
 * What the review dialog may do after buy, sell or sendSignedBuy throws.
 * - "signed": the relay refused or failed a signed order; ask the API about the intent (signedNext).
 * - "unknown": a transaction was broadcast and its outcome is not known: never offer the same order
 *   again; show the hash and allow only a new quote.
 * - "retry": nothing was broadcast; the same order may be confirmed again.
 */
export type AfterError =
  | { kind: "signed"; refusal: RelayRefused }
  | { kind: "unknown"; hash: Hex }
  | { kind: "retry"; text: string; requote: boolean };

export function afterError(e: unknown): AfterError {
  if (e instanceof RelayRefused) return { kind: "signed", refusal: e };
  if (e instanceof TxError && e.hash !== null) return { kind: "unknown", hash: e.hash };
  const requote = e instanceof GuardError && e.check === "quote.bound";
  return { kind: "retry", text: flowErrorText(e), requote };
}

// Relay answers after which the relay may still have submitted (mirrors tx/flows.ts).
const MAYBE_SUBMITTED = new Set(["NETWORK", "TIMEOUT", "BAD_RESPONSE", "INTERNAL", "UPSTREAM_RPC"]);
/** An API error code that says the relay did not take the order. */
function refusedOutright(code: string): boolean {
  return (ERROR_CODES as readonly string[]).includes(code) && !MAYBE_SUBMITTED.has(code);
}

/** The relay may have sent this signed order: no other one until its deadline has passed or its state is known. */
export const maybeSubmitted = (code: string): boolean =>
  code !== "NOT_FILLED" && !refusedOutright(code);

export type SignedState =
  | "checking" // no answer from /v1/intents yet
  | "waiting" // the relay broadcast it, or the API says mined and the site is still checking the receipt
  | "filled" // the site proved the fill on its own RPC (§6.4 relay receipt): done
  | "used" // the authorization was used or replaced: never resend
  | "offer" // nothing was broadcast and it is still valid: "Send this signed order from your wallet"
  | "late" // nothing was broadcast, and the chain's clock is behind real time: not offered, new quote later
  | "expired" // nothing was broadcast and the deadline passed: new quote
  | "reverted" // the relay's transaction did not fill: new quote, never this intent again
  | "unknown"; // cannot tell: no resend, show the hash

export type SignedInput = {
  /** Who broadcast last: the relay (RelayRefused) or the user's wallet (sendSignedBuy unknown). */
  source: "relay" | "wallet";
  /** RelayRefused.code; "" for the wallet source. */
  code: string;
  /** The last /v1/intents answer for THIS intent (see intentAnswer); null until one arrives. */
  status: IntentStatus | null;
  /** /v1/intents could not be read. */
  apiFailed: boolean;
  /** The polling budget is spent: undecided states become "unknown". */
  timedOut: boolean;
  blockTs: number | null;
  deadline: bigint;
  /**
   * The site's own check of the relay's receipt (flows.proveRelayFill) once the API says "mined":
   * the API is a convenience, so "mined" alone never shows a fill (B7).
   */
  proof: FillProof;
};
export type FillProof = "pending" | "proven" | "failed";

/** A mined relay order whose fill the site must prove on chain: the relay's hash, else null. */
export function fillToProve(i: Pick<SignedInput, "source" | "code" | "status">): Hex | null {
  if (i.source !== "relay" || i.code === "NOT_FILLED") return null;
  const relay = i.status?.relay;
  return relay?.status === "mined" && relay.txHash ? relay.txHash : null;
}

/** The next step for a signed order (B39 with /v1/intents). Never offers a resend when in doubt. */
export function signedNext(i: SignedInput): SignedState {
  const state = decide(i);
  return i.timedOut && (state === "checking" || state === "waiting") ? "unknown" : state;
}

function decide(i: SignedInput): SignedState {
  if (i.status === null) return i.apiFailed ? "unknown" : "checking";
  const s = i.status;
  const relay = s.relay?.status ?? null;
  if (i.source === "relay" && relay === "mined" && i.code !== "NOT_FILLED") {
    // Shown as filled only after the receipt check on the site's RPC; a failed check is unknown.
    if (!s.relay?.txHash) return "unknown";
    if (i.proof === "proven") return "filled";
    return i.proof === "failed" ? "unknown" : "waiting";
  }
  if (s.executed === true || relay === "superseded") return "used";
  // The user's own transaction may still be pending: wait for `executed`, never resend.
  if (i.source === "wallet") return "unknown";
  if (relay === "sent") return "waiting";
  if (relay === "reverted" || relay === "mined") return "reverted";
  // A resend needs the API to say the authorization is unused (executed === false, not null).
  const unused = s.executed === false;
  const open = i.blockTs === null ? null : signedOrderOpen(i.blockTs, i.deadline);
  if (relay === "dropped") {
    if (!unused || open === null) return "unknown";
    return open ? "offer" : "expired";
  }
  // No relay record.
  if (!s.stored && s.deadline === null) return "unknown";
  if (!refusedOutright(i.code) || !unused || open === null) return "unknown";
  // Whoever trades now may know prices from after the end of trading: the site does not help an order past that.
  if (i.code === "CHAIN_TIME_LATE") return "late";
  return open ? "offer" : "expired";
}

/** One /v1/intents answer, remembered with the intent it was asked for. */
export type IntentAnswer = { intentId: Hex; status: IntentStatus | null; failed: boolean };

/**
 * The answer for `intentId` only: an answer for another intent (an earlier review, or the
 * payload naming a different id) counts as no answer at all.
 */
export function intentAnswer(
  a: IntentAnswer | null,
  intentId: Hex,
): { status: IntentStatus | null; apiFailed: boolean } {
  const want = intentId.toLowerCase();
  if (!a || a.intentId.toLowerCase() !== want) return { status: null, apiFailed: false };
  const status = a.status && a.status.intentId.toLowerCase() === want ? a.status : null;
  return { status, apiFailed: a.failed };
}

/** States in which /v1/intents keeps being polled while the dialog is open. */
export function signedPolls(state: SignedState): boolean {
  return state === "checking" || state === "waiting" || state === "unknown";
}
export const INTENT_POLL_MS = 3_000;
export const INTENT_POLL_LIMIT_MS = 60_000;

export const USED_TEXT = "This order has already been used.";
export const REVERTED_TEXT =
  "The relay's transaction did not fill this order. It will not be sent again: review a new quote.";
export const WAITING_TEXT = "The relay sent this order. Waiting for it to be mined.";
export const CHECKING_TEXT = "Checking this order with the Closari API…";

export function signedText(state: SignedState): string {
  switch (state) {
    case "checking":
      return CHECKING_TEXT;
    case "waiting":
      return WAITING_TEXT;
    case "filled":
      return "The relay's transaction filled this order.";
    case "used":
      return USED_TEXT;
    case "offer":
      return "This signed order was not sent. You can send it from your wallet; it can fill at most once.";
    case "late":
      return "This signed order was not sent. Review a new quote once the chain has caught up.";
    case "expired":
      return SIGNED_EXPIRED_TEXT;
    case "reverted":
      return REVERTED_TEXT;
    case "unknown":
      return UNKNOWN_TEXT;
  }
}

/**
 * The hash to show for a signed order: the user's own broadcast for the wallet source; for the
 * relay source the relay's from /v1/intents, else the one the relay returned.
 */
export function signedHash(
  source: "relay" | "wallet",
  status: IntentStatus | null,
  known: Hex | null,
): Hex | null {
  if (source === "wallet") return known;
  return status?.relay?.txHash ?? known;
}

export type { SignedBuy };
