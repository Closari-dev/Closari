// The M5a REST client (spec §5): envelope checks, typed parsing (D16), retries for reads only (D19), and the
// caller's key and identity (D9–D11). From an API error, only its code (shape-checked), the API's message (capped)
// and its details (capped) pass through (D7). Network and transport texts never do; they map to fixed client texts.
import type { Address, Hex } from "viem";
import type { z } from "zod";
import type { HeaderNames } from "../config.ts";
import {
  type Account,
  type ApiKeyResult,
  type BuildResult,
  type ClaimsBuild,
  type Geo,
  type IncompleteSettlement,
  type IntentRecord,
  type Market,
  type MarketDetail,
  type Meta,
  type PoolCall,
  type PoolWithdraw,
  type Positions,
  type Quote,
  type RelayResult,
  type Settlement,
  type Status,
  zAccount,
  zAny,
  zApiKey,
  zBuildResult,
  zClaimsBuild,
  zGeo,
  zIntentRecord,
  zMarket,
  zMarketDetail,
  zMeta,
  zPoolCall,
  zPoolWithdraw,
  zPositions,
  zQuote,
  zRelayResult,
  zSettlementAnswer,
  zStatus,
} from "./types.ts";

/** The M5a §8.7 catalogue plus the relay codes of M5a Task 10 (D28). Unknown codes still pass through. */
export const API_CODES = [
  "BAD_REQUEST",
  "BODY_TOO_LARGE",
  "NOT_FOUND",
  "API_KEY_INVALID",
  "STAKE_LINK_INVALID",
  "GEO_BLOCKED",
  "RATE_LIMITED",
  "MARKET_NOT_TRADING",
  "MARKET_HALTED",
  "CORPORATE_ACTION_STOP",
  "SIMULATION_REVERTED",
  "INTENT_EXPIRED",
  "USDG_MODE_CHANGED",
  "SIGNATURE_INVALID",
  "RELAY_DISABLED",
  "RELAY_ACCOUNT_CAP",
  "RELAY_CONNECTION_CAP",
  "RELAY_GLOBAL_CAP",
  "RELAY_ORDER_TOO_SMALL",
  "RELAY_DUPLICATE",
  "RELAY_OWNER_CONTRACT",
  "RELAY_GAS_LIMIT",
  "RELAY_FEE_CAP",
  "DEPOSITS_CLOSED",
  "DEPOSITS_FROZEN",
  "DEPOSIT_CAP_REACHED",
  "DEPOSIT_PRICE_STRETCHED",
  "DEPOSIT_TOO_SMALL",
  "WITHDRAW_REQUEST_TOO_SMALL",
  "STREAM_BACKPRESSURE",
  "UPSTREAM_RPC",
  "CHAIN_TIME_LATE",
  "INDEXER_BEHIND",
  "INTERNAL",
] as const;
export type ApiCode = (typeof API_CODES)[number];

export const MCP_CODES = [
  "API_UNREACHABLE",
  "API_TIMEOUT",
  "API_BAD_RESPONSE",
  "ANSWER_REFUSED",
  "BAD_INPUT",
  "INTERNAL",
  "CHAIN_UNAVAILABLE",
  "RECOVERY_UNSUPPORTED",
  "RECOVERY_EXITS_ONLY",
  "CHAIN_NOT_CONFIGURED",
  "STAKING_NOT_OPEN",
] as const;
export type McpCode = (typeof MCP_CODES)[number];

/** Fixed texts for the client-side codes. copy.ts repeats them for the copy check; a test keeps them equal. */
export const CLIENT_MESSAGES = {
  API_UNREACHABLE: "The Closari API could not be reached.",
  API_TIMEOUT: "The Closari API did not answer in time.",
  API_BAD_RESPONSE: "The Closari API sent a response this server does not understand.",
  BAD_INPUT: "The tool input is not valid.",
} as const;
/** An API error code: upper-case words, digits and underscores (the M5a catalogue shape). */
const CODE_RE = /^[A-Z][A-Z0-9_]{1,39}$/;

export class ApiFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly details?: Record<string, unknown>,
    readonly retryAfter?: number,
    readonly hint?: string,
  ) {
    super(message);
    this.name = "ApiFailure";
  }
}

export type Forward = {
  ip: string;
  country: string | null;
  region: string | null;
  asn: string | null;
};
export type ClientOptions = {
  baseUrl: string;
  timeoutMs: number;
  apiKey?: string | null;
  forward?: Forward | null;
  headerNames: HeaderNames;
  fetch?: typeof fetch;
  retryDelayMs?: number;
};
export type Res<T> = { data: T; meta: Meta };
export type Page<T> = Res<T[]> & { nextCursor: string | null };
export type BuildBody = {
  market: Address;
  owner: Address;
  outcome: number;
  side: "buy" | "sell";
  shares: string;
  maxTotal?: string;
  minNet?: string;
  slippageBps?: number;
  deadline?: number;
  builder?: Address;
  mode: "auto" | "eip3009" | "permit2" | "direct";
};
/** M5a pool.build for an LP exit; amounts are base-unit strings. */
export type PoolWithdrawBody =
  | {
      kind: "withdrawInstant";
      owner: Address;
      shares: string;
      receiver?: Address;
      minAssets: string;
    }
  | { kind: "requestWithdraw"; owner: Address; shares: string; receiver?: Address };
type Query = Record<string, string | number | undefined>;
type Opts<T> = { query?: Query; body?: unknown; schema: z.ZodType<T>; write: boolean };

const MAX_MESSAGE = 300;
const MAX_DETAILS = 2_000;
const enc = encodeURIComponent;
const bad = (status: number) =>
  new ApiFailure("API_BAD_RESPONSE", CLIENT_MESSAGES.API_BAD_RESPONSE, status);

export class ApiClient {
  private readonly f: typeof fetch;
  constructor(private readonly o: ClientOptions) {
    this.f = o.fetch ?? fetch;
  }

  calendar(q: { from: string | number; to: string | number }): Promise<Res<unknown>> {
    return this.one("GET", "/v1/calendar", { query: q, schema: zAny, write: false });
  }
  markets(q: {
    date?: string | number;
    ticker?: string;
    kind?: string;
    state?: string;
    limit?: number;
    cursor?: string;
  }): Promise<Page<Market>> {
    return this.page("/v1/markets", { query: q, schema: zMarket, write: false });
  }
  market(address: Address): Promise<Res<MarketDetail>> {
    return this.one("GET", `/v1/markets/${enc(address)}`, { schema: zMarketDetail, write: false });
  }
  quote(
    address: Address,
    q: { outcome: number; shares: bigint; side: "buy" | "sell"; account?: Address },
  ): Promise<Res<Quote>> {
    const query = {
      outcome: q.outcome,
      shares: q.shares.toString(),
      side: q.side,
      account: q.account,
    };
    return this.one("GET", `/v1/markets/${enc(address)}/quote`, {
      query,
      schema: zQuote,
      write: false,
    });
  }
  history(
    address: Address,
    q: { interval: string; from?: number; to?: number },
  ): Promise<Res<unknown>> {
    return this.one("GET", `/v1/markets/${enc(address)}/history`, {
      query: q,
      schema: zAny,
      write: false,
    });
  }
  buildTrade(body: BuildBody): Promise<Res<BuildResult>> {
    return this.one("POST", "/v1/trades/build", { body, schema: zBuildResult, write: true });
  }
  relay(body: { intentId: Hex; signature: Hex }): Promise<Res<RelayResult>> {
    return this.one("POST", "/v1/trades/relay", {
      body,
      schema: zRelayResult,
      write: true,
    });
  }
  positions(account: Address): Promise<Res<Positions>> {
    return this.one("GET", `/v1/positions/${enc(account)}`, { schema: zPositions, write: false });
  }
  account(account: Address): Promise<Res<Account>> {
    return this.one("GET", `/v1/accounts/${enc(account)}`, { schema: zAccount, write: false });
  }
  intent(intentId: Hex): Promise<Res<IntentRecord>> {
    return this.one("GET", `/v1/intents/${enc(intentId)}`, {
      schema: zIntentRecord,
      write: false,
    });
  }
  buildPoolClaim(receiver: Address): Promise<Res<PoolCall>> {
    return this.one("POST", "/v1/pool/build", {
      body: { kind: "claimWithdrawal", receiver },
      schema: zPoolCall,
      write: true,
    });
  }
  buildPoolWithdraw(body: PoolWithdrawBody): Promise<Res<PoolWithdraw>> {
    return this.one("POST", "/v1/pool/build", { body, schema: zPoolWithdraw, write: true });
  }
  buildClaims(account: Address): Promise<Res<ClaimsBuild>> {
    return this.one("POST", "/v1/claims/build", {
      body: { account },
      schema: zClaimsBuild,
      write: true,
    });
  }
  settlement(
    ticker: string,
    date: string | number,
  ): Promise<Res<Settlement | IncompleteSettlement>> {
    return this.one("GET", `/v1/settlements/${enc(ticker)}/${enc(String(date))}`, {
      schema: zSettlementAnswer,
      write: false,
    });
  }
  builder(address: Address): Promise<Res<unknown>> {
    return this.one("GET", `/v1/builders/${enc(address)}`, { schema: zAny, write: false });
  }
  pool(): Promise<Res<unknown>> {
    return this.one("GET", "/v1/pool", { schema: zAny, write: false });
  }
  status(): Promise<Res<Status>> {
    return this.one("GET", "/v1/status", { schema: zStatus, write: false });
  }
  /** One GET /v1/status with its own timeout and no retry: whether the API answers now (closari_recovery_info). */
  async probe(timeoutMs: number): Promise<Res<Status>> {
    const { env, status } = await this.once(
      "GET",
      new URL(`${this.o.baseUrl}/v1/status`),
      undefined,
      timeoutMs,
    );
    const data = zStatus.safeParse(env.data);
    if (!data.success) throw bad(status);
    return { data: data.data, meta: env.meta };
  }
  stats(): Promise<Res<unknown>> {
    return this.one("GET", "/v1/stats", { schema: zAny, write: false });
  }
  geo(): Promise<Res<Geo>> {
    return this.one("GET", "/v1/geo", { schema: zGeo, write: false });
  }
  createKey(): Promise<Res<ApiKeyResult>> {
    return this.one("POST", "/v1/keys", { body: {}, schema: zApiKey, write: true });
  }

  private async one<T>(method: "GET" | "POST", path: string, o: Opts<T>): Promise<Res<T>> {
    const { env, status } = await this.send(method, path, o);
    const data = o.schema.safeParse(env.data);
    if (!data.success) throw bad(status);
    return { data: data.data, meta: env.meta };
  }

  private async page<T>(path: string, o: Opts<T>): Promise<Page<T>> {
    const { env, status } = await this.send("GET", path, o);
    if (!Array.isArray(env.data)) throw bad(status);
    const items: T[] = [];
    for (const x of env.data) {
      const r = o.schema.safeParse(x);
      if (!r.success) throw bad(status);
      items.push(r.data);
    }
    return {
      data: items,
      meta: env.meta,
      nextCursor: typeof env.nextCursor === "string" ? env.nextCursor : null,
    };
  }

  private headers(post: boolean): Headers {
    const h = new Headers({ accept: "application/json" });
    if (post) h.set("content-type", "application/json");
    if (this.o.apiKey) h.set("authorization", `Bearer ${this.o.apiKey}`);
    const fw = this.o.forward;
    if (fw) {
      const n = this.o.headerNames;
      h.set("x-real-ip", fw.ip);
      if (fw.country) h.set(n.country, fw.country);
      if (fw.region) h.set(n.region, fw.region);
      if (fw.asn) h.set(n.asn, fw.asn);
    }
    return h;
  }

  /** One request with D19's single retry for reads; gives the checked envelope. */
  private async send<T>(method: "GET" | "POST", path: string, o: Opts<T>) {
    const url = new URL(this.o.baseUrl + path);
    for (const [k, v] of Object.entries(o.query ?? {}))
      if (v !== undefined) url.searchParams.set(k, String(v));
    try {
      return await this.once(method, url, o.body);
    } catch (e) {
      const retry =
        !o.write &&
        e instanceof ApiFailure &&
        (e.code === "API_UNREACHABLE" || e.status === 502 || e.status === 503);
      if (!retry) throw e;
      await Bun.sleep(this.o.retryDelayMs ?? 250);
      return this.once(method, url, o.body);
    }
  }

  private async once(
    method: "GET" | "POST",
    url: URL,
    body: unknown,
    timeoutMs = this.o.timeoutMs,
  ) {
    // Built outside the fetch try block: an invalid header value is caller input, not a network failure.
    let headers: Headers;
    try {
      headers = this.headers(method === "POST");
    } catch {
      throw new ApiFailure("BAD_INPUT", CLIENT_MESSAGES.BAD_INPUT, 0);
    }
    let res: Response;
    try {
      res = await this.f(url.href, {
        method,
        headers,
        body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
        // A redirect would replay the forwarded identity and key to another host, so it is an error.
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const name = (e as { name?: string } | null)?.name;
      if (name === "TimeoutError" || name === "AbortError")
        throw new ApiFailure("API_TIMEOUT", CLIENT_MESSAGES.API_TIMEOUT, 0);
      throw new ApiFailure("API_UNREACHABLE", CLIENT_MESSAGES.API_UNREACHABLE, 0);
    }
    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch (e) {
      // The same signal bounds the body read, so a late abort is still a timeout.
      const name = (e as { name?: string } | null)?.name;
      if (name === "TimeoutError" || name === "AbortError")
        throw new ApiFailure("API_TIMEOUT", CLIENT_MESSAGES.API_TIMEOUT, 0);
      throw bad(res.status);
    }
    if (!res.ok) {
      const err = (
        parsed as { error?: { code?: unknown; message?: unknown; details?: unknown } } | null
      )?.error;
      if (
        !err ||
        typeof err.code !== "string" ||
        !CODE_RE.test(err.code) ||
        typeof err.message !== "string"
      )
        throw bad(res.status);
      const details =
        err.details &&
        typeof err.details === "object" &&
        JSON.stringify(err.details).length <= MAX_DETAILS
          ? (err.details as Record<string, unknown>)
          : undefined;
      const ra = Number(res.headers.get("retry-after"));
      throw new ApiFailure(
        err.code,
        err.message.slice(0, MAX_MESSAGE),
        res.status,
        details,
        Number.isFinite(ra) && ra > 0 ? ra : undefined,
      );
    }
    const env = parsed as { data?: unknown; meta?: unknown; nextCursor?: unknown } | null;
    const meta = zMeta.safeParse(env?.meta);
    if (!env || !meta.success || !("data" in env)) throw bad(res.status);
    return {
      env: { data: env.data, meta: meta.data, nextCursor: env.nextCursor },
      status: res.status,
    };
  }
}
