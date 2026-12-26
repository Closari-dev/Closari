import type { Address, Hex } from "viem";
import { formatUsdg } from "../format.ts";
import { NO_COUNTRY_BUY, REGION_BUY } from "../geo.ts";
import { tooLargeText } from "../size.ts";
import { revertNameText } from "../tx/send.ts";
import type {
  Account,
  ApiMarket,
  ApiMarketDetail,
  ApiTrade,
  BuilderInfo,
  BuildRequest,
  BuildResponse,
  Envelope,
  ErrorBody,
  ErrorCode,
  Geo,
  History,
  HistoryInterval,
  IntentStatus,
  KeyCreated,
  KeyLinked,
  Kind,
  MarketState,
  Paged,
  Pool,
  Positions,
  Quote,
  RelayResponse,
  Settlement,
  Stats,
  Status,
} from "./types.ts";

type ClientCode = ErrorCode | "NETWORK" | "TIMEOUT" | "BAD_RESPONSE";

export class ApiError extends Error {
  constructor(
    readonly code: ClientCode,
    readonly status: number,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export type ApiClient = {
  markets(q: {
    date?: string;
    ticker?: string;
    kind?: Kind;
    state?: MarketState;
    limit?: number;
    cursor?: string;
  }): Promise<Paged<ApiMarket>>;
  market(address: Address): Promise<Envelope<ApiMarketDetail>>;
  quote(
    address: Address,
    q: { outcome: number; shares: bigint; side: "buy" | "sell"; account?: Address },
  ): Promise<Envelope<Quote>>;
  history(
    address: Address,
    q: { interval: HistoryInterval; from?: number; to?: number },
  ): Promise<Envelope<History>>;
  trades(address: Address, q?: { limit?: number; cursor?: string }): Promise<Paged<ApiTrade>>;
  build(body: BuildRequest): Promise<Envelope<BuildResponse>>;
  relay(body: { intentId: Hex; signature: Hex }): Promise<Envelope<RelayResponse>>;
  intent(intentId: Hex): Promise<Envelope<IntentStatus>>;
  positions(account: Address): Promise<Envelope<Positions>>;
  account(account: Address): Promise<Envelope<Account>>;
  pool(): Promise<Envelope<Pool>>;
  builder(address: Address): Promise<Envelope<BuilderInfo>>;
  settlement(ticker: string, date: string): Promise<Envelope<Settlement>>;
  status(): Promise<Envelope<Status>>;
  stats(): Promise<Envelope<Stats>>;
  geo(): Promise<Envelope<Geo>>;
  createKey(): Promise<Envelope<KeyCreated>>;
  linkKey(
    key: string,
    body: { account: Address; issuedAt: number; signature: Hex },
  ): Promise<Envelope<KeyLinked>>;
};

type Query = Record<string, string | number | bigint | undefined>;

function qs(q: Query | undefined): string {
  if (!q) return "";
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined) p.append(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
}

const seg = encodeURIComponent;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

export function createApiClient(
  baseUrl: string,
  opts: { fetch?: typeof fetch; timeoutMs?: number; signal?: AbortSignal } = {},
): ApiClient {
  const base = baseUrl.replace(/\/+$/, "");
  const timeoutMs = opts.timeoutMs ?? 10_000;

  async function request<T>(
    method: "GET" | "POST",
    path: string,
    o: { query?: Query; body?: unknown; auth?: string } = {},
  ): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (o.body !== undefined) headers["content-type"] = "application/json";
    if (o.auth !== undefined) headers.authorization = `Bearer ${o.auth}`;
    const ctl = new AbortController();
    let timedOut = false;
    const onAbort = () => ctl.abort();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts.signal?.aborted) ctl.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        ctl.abort();
        reject(new ApiError("TIMEOUT", 0, "timeout"));
      }, timeoutMs);
    });
    const init: RequestInit = {
      method,
      headers,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      signal: ctl.signal,
    };
    if (o.body !== undefined) init.body = JSON.stringify(o.body);
    const doFetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
    try {
      const run = async (): Promise<T> => {
        let res: Response;
        let text: string;
        try {
          res = await doFetch(`${base}/v1${path}${qs(o.query)}`, init);
          text = await res.text();
        } catch (e) {
          if (e instanceof ApiError) throw e;
          throw new ApiError(timedOut ? "TIMEOUT" : "NETWORK", 0, "network");
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = undefined;
        }
        if (!res.ok) {
          const err = isObj(parsed) ? parsed.error : undefined;
          if (isObj(err) && typeof err.code === "string") {
            throw new ApiError(
              err.code as ErrorCode,
              res.status,
              typeof err.message === "string" ? err.message : "",
              isObj(err.details) ? err.details : undefined,
            );
          }
          throw new ApiError("BAD_RESPONSE", res.status, "unparseable error body");
        }
        if (!isObj(parsed) || !("data" in parsed) || !isObj(parsed.meta)) {
          throw new ApiError("BAD_RESPONSE", res.status, "missing data or meta");
        }
        return parsed as T;
      };
      return await Promise.race([run(), timeout]);
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
  }

  const get = <T>(path: string, query?: Query) => request<T>("GET", path, { query });
  const post = <T>(path: string, body: unknown, auth?: string) =>
    request<T>("POST", path, { body, auth });

  return {
    markets: (q) => get("/markets", q),
    market: (a) => get(`/markets/${seg(a)}`),
    quote: (a, q) => get(`/markets/${seg(a)}/quote`, q),
    history: (a, q) => get(`/markets/${seg(a)}/history`, q),
    trades: (a, q) => get(`/markets/${seg(a)}/trades`, q),
    build: (body) => post("/trades/build", body),
    relay: (body) => post("/trades/relay", body),
    intent: (id) => get(`/intents/${seg(id)}`),
    positions: (a) => get(`/positions/${seg(a)}`),
    account: (a) => get(`/accounts/${seg(a)}`),
    pool: () => get("/pool"),
    builder: (a) => get(`/builders/${seg(a)}`),
    settlement: (t, d) => get(`/settlements/${seg(t)}/${seg(d)}`),
    status: () => get("/status"),
    stats: () => get("/stats"),
    geo: () => get("/geo"),
    createKey: () => post("/keys", {}),
    linkKey: (key, body) => post("/keys/link", body, key),
  };
}

/** The most markets one markets.list page holds (the API's own default is 50). */
export const MARKETS_PAGE = 500;

/**
 * Every market matching `q`, following markets.list's cursor (newest day first), at most `maxPages` pages: the
 * API cuts a page at its limit, so one request can miss markets of a busy day.
 */
export async function listMarkets(
  api: Pick<ApiClient, "markets">,
  q: { date?: string; ticker?: string; kind?: Kind; state?: MarketState },
  maxPages = 10,
): Promise<ApiMarket[]> {
  const out: ApiMarket[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < maxPages; i++) {
    const page = await api.markets({ ...q, limit: MARKETS_PAGE, cursor });
    out.push(...page.data);
    if (!page.nextCursor) return out;
    cursor = page.nextCursor;
  }
  console.warn(`markets: stopped at ${maxPages} pages; later pages not read`);
  return out;
}

/** An amount that the API gives in an error's details; null when it is not one. */
const baseUnits = (x: unknown): bigint | null =>
  typeof x === "string" && /^[0-9]{1,30}$/.test(x) ? BigInt(x) : null;

export const CHAIN_LATE =
  "The chain's clock is behind real time. Trading here and signed orders wait until it has caught up.";

// Fixed copy per code. The server's message is never shown: API copy may change.
export function errorText(e: unknown): string {
  if (!(e instanceof ApiError)) return "The request could not be completed.";
  switch (e.code) {
    case "GEO_BLOCKED":
      return e.details?.reason === "noCountry" ? NO_COUNTRY_BUY : REGION_BUY;
    case "MARKET_HALTED":
      return "Trading has ended for this market.";
    case "MARKET_NOT_TRADING":
      return "This market is not trading.";
    case "CORPORATE_ACTION_STOP":
      return "Trading is stopped for a corporate action on this token.";
    // The day's number of relayed orders, or five that failed in a row: both end with the UTC day.
    case "RELAY_ACCOUNT_CAP":
      return "Gas-free orders are off for this account until midnight UTC. Send from your wallet instead.";
    case "RELAY_CONNECTION_CAP":
      return "This internet connection has no gas-free orders left today. Send from your wallet instead.";
    case "RELAY_ORDER_TOO_SMALL": {
      const least = baseUnits(e.details?.minGross);
      const which = least === null ? "" : `: the least is ${formatUsdg(least)}`;
      return `This order is too small to be gas-free${which}. Make it larger, or send from your wallet.`;
    }
    case "BODY_TOO_LARGE":
      return "The request is too large.";
    case "RELAY_OWNER_CONTRACT":
      return "This account has code of its own (a smart wallet), and USDC may refuse its signature. Review a new quote: the order then goes from your wallet as a normal transaction.";
    case "RELAY_GAS_LIMIT":
      return "This order needs more gas than the relay allows. Send from your wallet instead.";
    case "RELAY_FEE_CAP":
      return "Network fees are above the relay's limit right now. Try again later, or send from your wallet.";
    case "CHAIN_TIME_LATE":
      return CHAIN_LATE;
    case "RATE_LIMITED":
      return "Too many requests. Try again shortly.";
    case "NETWORK":
    case "TIMEOUT":
    case "UPSTREAM_RPC":
      return "The Closari API could not be reached.";
    case "SIMULATION_REVERTED": {
      const most = baseUnits(e.details?.maxShares);
      if (e.details?.error === "PriceOutOfBounds" && most !== null)
        return tooLargeText(most - (most % 10_000n)); // hundredths of a share are enough
      return revertNameText(e.details?.error);
    }
    default:
      return "The request could not be completed.";
  }
}

export type { ErrorBody };
