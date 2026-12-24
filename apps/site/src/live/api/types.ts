// The M5a API's wire shapes, derived from its exported router type (`AppRouter`, apps/api/src/router.ts). Every
// import here is type-only: no server code enters the browser bundle (bundle-check.mjs greps the build for it).
// The REST bodies at /v1 are the procedures' outputs exactly ({data, meta}, plus nextCursor on a page: rest.ts
// returns runProc's result as JSON), so the REST client uses the tRPC output types as they are.
//
// Three refinements, each with its reason beside it:
// - `Narrow`: the server's inferred type is wider than what its code can send (a ternary of string literals infers
//   `string`; enc.ts encoders return `| null` even for a not-null input). A narrowed field must stay assignable to
//   the server's type, so a server change that contradicts it fails the site's typecheck.
// - `Widen`: the site accepts more than the server's type (a sparse array serialises its holes as null; a nullable
//   column read as not-null). The server's type must stay assignable to the widened one.
// - `Wire`: the server's type is another shape than the value it sends (a jsonb state read under another type).
// Integers wider than 32 bits are decimal strings and timestamps are unix seconds (D30).
import type { AppRouter } from "@closari/api";
import type { proof } from "@closari/core";
import type { StreamMessage as DbStreamMessage } from "@closari/db";
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";
import type { Address, Hex } from "viem";
import type { ApiCode } from "../../../../api/src/errors.ts";

type Out = inferRouterOutputs<AppRouter>;
type In = inferRouterInputs<AppRouter>;
type Data<T> = T extends { data: infer D } ? D : never;
type Item<T> = T extends readonly (infer I)[] ? I : never;
type Flat<T> = { [K in keyof T]: T[K] } & {};
/** T with the fields of N in place of its own; each must be assignable to the server's type of that field. */
type Narrow<T, N extends { [K in keyof N]: K extends keyof T ? T[K] : never }> = Flat<
  Omit<T, keyof N> & N
>;
/** T with the fields of W in place of its own; the server's type of each field must be assignable to W's. */
type Widen<
  T,
  W extends { [K in keyof W]: K extends keyof T ? (T[K] extends W[K] ? unknown : never) : never },
> = Flat<Omit<T, keyof W> & W>;
/** T with the fields of W in place of its own, unchecked: the server's type is not the shape it sends. */
type Wire<T, W extends { [K in keyof W]: K extends keyof T ? unknown : never }> = Flat<
  Omit<T, keyof W> & W
>;

export type Kind = ApiMarket["kind"];
export type MarketState = ApiMarket["state"];
/** envelope.ts Meta: the blocks are null before the indexer has a cursor or the head is read. */
export type Meta = Out["status"]["get"]["meta"];
export type Envelope<T> = { data: T; meta: Meta };
/** envelope.ts PageOf. */
export type Paged<T> = { data: T[]; nextCursor: string | null; meta: Meta };
// errors.ts STATUS keys, checked against its ApiCode below (a type-only import): the site checks codes at run time.
export const ERROR_CODES = [
  "BAD_REQUEST",
  "NOT_FOUND",
  "API_KEY_INVALID",
  "STAKE_LINK_INVALID",
  "GEO_BLOCKED",
  "RATE_LIMITED",
  "BODY_TOO_LARGE",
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
  "RELAY_ORDER_TOO_SMALL",
  "RELAY_GLOBAL_CAP",
  "RELAY_DUPLICATE",
  "RELAY_OWNER_CONTRACT",
  "RELAY_GAS_LIMIT",
  "RELAY_FEE_CAP",
  "STREAM_BACKPRESSURE",
  "UPSTREAM_RPC",
  "INDEXER_BEHIND",
  "INTERNAL",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;
/** A compile error when ERROR_CODES and errors.ts's ApiCode differ by a code, either way. */
export type ErrorCodesMatchApi = Assert<Same<ErrorCode, ApiCode>>;

export type ErrorBody = {
  error: { code: ErrorCode; message: string; details?: Record<string, unknown> };
};

type RawMarket = Item<Data<Out["markets"]["list"]>>;
/** procs/encode.ts encodeMarket: a market as every endpoint shows it. The timestamps are not-null columns (the
 *  encoder's enc.ts types them nullable). `ticker` is the token address when the asset row is missing; `slot` is
 *  the index in the factory's dayInfo markets; `edgesShareEquivalent8` is display only. */
export type ApiMarket = Narrow<RawMarket, { createdTs: number; openTs: number; closeTs: number }>;
/** procs/encode.ts: the settlement rule in plain words (copy/rules.ts). */
export type MarketRule = ApiMarket["rule"];
/** procs/markets.ts markets.get: the market plus its state and prices read at the head block. */
export type ApiMarketDetail = Narrow<
  Data<Out["markets"]["get"]>,
  { createdTs: number; openTs: number; closeTs: number }
>;
/** trade/quote.ts Quote. `priceAfterWad`: every outcome's price after the trade, computed off-chain. */
export type Quote = Data<Out["markets"]["quote"]>;
export type HistoryInterval = History["interval"];
type RawHistory = Data<Out["markets"]["history"]>;
type RawTradeHistory = Extract<RawHistory, { interval: "trade" }>;
type RawBucketHistory = Exclude<RawHistory, { interval: "trade" }>;
/** procs/history.ts, interval "trade": one point per trade. `pricesWad` is filled by outcome index from the
 *  price points, so an outcome with no row is a hole, which JSON sends as null. */
export type HistoryTradePoint = Widen<
  Narrow<Item<RawTradeHistory["points"]>, { tx: Hex }>,
  { pricesWad: (string | null)[] }
>;
/** procs/history.ts, bucketed intervals: per outcome, by index. An outcome with no row in a bucket is a hole,
 *  sent as null. */
export type HistoryBucket = Widen<
  Item<RawBucketHistory["points"]>,
  {
    open: (string | null)[];
    high: (string | null)[];
    low: (string | null)[];
    close: (string | null)[];
  }
>;
// The points are checked one by one above (a trade point is both narrowed and widened, so the array is set here).
export type History =
  | Wire<RawTradeHistory, { points: HistoryTradePoint[] }>
  | Widen<RawBucketHistory, { points: HistoryBucket[] }>;
/** procs/markets.ts markets.trades. `ts` is a not-null column. */
export type ApiTrade = Narrow<
  Item<Data<Out["markets"]["trades"]>>,
  { ts: number; tx: Hex; side: "BUY" | "SELL" }
>;
type RawBuild = Data<Out["trades"]["build"]>;
/** trade/intent.ts IntentJson: every uint as a decimal string. */
export type TradeIntent = Narrow<
  RawBuild["intent"],
  { market: Address; owner: Address; builder: Address; salt: Hex }
>;
/** trades.build's input as the site sends it. */
export type BuildRequest = Narrow<
  In["trades"]["build"],
  {
    market: Address;
    owner: Address;
    shares: string;
    maxTotal?: string;
    minNet?: string;
    builder?: Address;
    salt?: Hex;
  }
>;
/** trade/build.ts toTypedJson: the EIP-712 request, every bigint as a decimal string. */
export type TypedDataJson = {
  domain: Record<string, unknown>;
  types: Record<string, { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
};
/** trade/build.ts BuildResult. The site never sends `direct` or `approve`: it encodes its own calls. */
export type BuildResponse = Narrow<
  RawBuild,
  { intent: TradeIntent; typedData: TypedDataJson | null }
>;
export type RelayResponse = Data<Out["trades"]["relay"]>;
type RawIntent = Data<Out["trades"]["intent"]>;
export type RelayStatus = NonNullable<RawIntent["relay"]>["status"];
/** procs/intents.ts: what the API knows about one built intent and its relay. */
export type IntentStatus = RawIntent;
type RawPositions = Data<Out["positions"]["get"]>;
/** procs/positions.ts encodePosition: `kind` is ABOVE or RANGE (encode.ts marketKind). */
export type Position = Item<RawPositions["positions"]>;
/** procs/positions.ts claimables: read live, only amounts above 0. */
export type ClaimableEntry = Item<RawPositions["claimable"]>;
export type DeferredClaim = Item<RawPositions["deferred"]>;
/** procs/positions.ts positions.get: positions with shares above 0. */
export type Positions = RawPositions;
type RawAccount = Data<Out["accounts"]["get"]>;
/** procs/accounts.ts: `result` is final for final markets, else an estimate at the latest prices. */
export type PnlRow = Narrow<Item<RawAccount["pnl"]>, { basis: "FINAL" | "ESTIMATE" }>;
/** procs/accounts.ts queuedRequests: unprocessed requests the account owns or receives. */
export type LpRequest = Item<RawAccount["queuedRequests"]>;
/** procs/accounts.ts accounts.get. `positions` includes rows whose shares are 0. The staking and LP amounts are
 *  read on chain as bigints, so enc.big never gives null for them. `relaysToday` counts sent, mined, reverted and
 *  superseded relays (RELAY_COUNTED); the cap is in Status.relay.caps.perAccount. */
export type Account = Narrow<
  RawAccount,
  {
    pnl: PnlRow[];
    staking: Narrow<
      RawAccount["staking"],
      {
        matureOf: string;
        pendingOf: Narrow<RawAccount["staking"]["pendingOf"], { amount: string }>;
      }
    >;
    lp: {
      balance: string;
      valueAtNavInstant: string;
      valueAtNavDeposit: string;
      owedWithdrawal: string;
      deposited: string;
      withdrawn: string;
      queuedValue: string;
      /** Value now, plus what is queued and was paid out, less what was deposited. Null after a share transfer. */
      result: string | null;
      transferred: boolean;
    };
  }
>;
type RawPool = Data<Out["pool"]["get"]>;
/** procs/pool.ts change: `since` is a pool_snapshots ts, a not-null column. */
export type PoolChange = Narrow<NonNullable<RawPool["changes"]["days7"]>, { since: number }>;
/** The fields for depositors, in USDG base units. A null was not read. */
type ForDepositors = {
  deposits: {
    status: "open" | "closed" | "full" | "frozen" | null;
    cap: string | null;
    room: string | null;
    min: string;
    freezeFrom: number | null;
    reopensAfter: number | null;
    dayBudget: string | null;
  };
  queue: { minRequest: string | null };
  poolReturn: { sinceLaunch: { from: number; to: number; bps: number } | null };
  /** At the value for withdrawals, before the exit fee, without what the team booked for no shares. */
  sharePrice: {
    launch: string | null;
    launchAt: number | null;
    now: string | null;
    changeBps: number | null;
    note: string;
  };
  disclosure: { version: string; points: string[]; accept: string };
};
/** procs/pool.ts. The amounts are read on chain as bigints (never null); NAV per share is NAV x 1e6 / totalSupply,
 *  null when the supply is 0. `funding.depositor` is null when it could not be read. `changes.note` is the API's fixed
 *  sentence: past changes, not annualised, not a forecast. */
export type Pool = Narrow<
  RawPool,
  {
    freeCash: string;
    reserved: string;
    navInstant: string;
    navDeposit: string;
    totalSupply: string;
    queue: {
      head: string;
      length: string;
      queuedShares: string;
      estimate: string;
      owedTotal: string;
    };
    changes: Narrow<
      RawPool["changes"],
      { days7: PoolChange | null; days30: PoolChange | null; sinceStart: PoolChange | null }
    >;
  }
> &
  ForDepositors;
/** procs/builders.ts. `claimable`: the markets FeeRouter.claimBuilder can pay now. */
export type BuilderInfo = Data<Out["builders"]["get"]>;
/** core's Verification as served: `recomputeOk` is null when no recompute ran. */
export type Verification = proof.Verification;
type RawSettlement = Data<Out["settlements"]["get"]>;
/** procs/settlements.ts: the stored bundle (core's proof.Bundle, which the procedure spreads from jsonb, so the
 *  router types it as unknown fields) plus the indexer's summary row. proof_bundles.recompute_ok is a nullable
 *  column (null when no recompute ran), though the procedure's row type says boolean. */
export type Settlement = proof.Bundle & {
  summary: Widen<
    Narrow<RawSettlement["summary"], { level: 0 | 1 | 2 | 3 }>,
    { recomputeOk: boolean | null }
  >;
};
type RawStatus = Data<Out["status"]["get"]>;
/** procs/status.ts alerts. first_seen and last_seen are not-null columns. */
export type AlertRow = Narrow<
  Item<RawStatus["alerts"]["open"]>,
  { since: number; lastSeen: number }
>;
/** procs/status.ts settlement rows. `proofLevel` and `verifyOk` are null when no bundle is stored yet;
 *  `recomputeMatches` is null when not recomputed, or the proof is unverifiable. */
export type StatusSettlement = Narrow<
  Item<RawStatus["settlement"]>,
  { proofLevel: 0 | 1 | 2 | 3 | null }
>;
/** procs/status.ts. `usdg` is the "usdg.mode" state trade/usdg.ts writes ({mode, at, domain, probe}; "unknown"
 *  with `at` null before the first probe), which the procedure reads as another shape. The relay caps are bigints
 *  in config.ts, so enc.big never gives null for them; `today` counts RELAY_COUNTED relays (superseded included). */
export type Status = Wire<
  Narrow<
    RawStatus,
    {
      alerts: { open: AlertRow[]; resolved7d: AlertRow[] };
      settlement: StatusSettlement[];
      relay: Narrow<
        RawStatus["relay"],
        {
          caps: Narrow<RawStatus["relay"]["caps"], { gasWei: string; maxGasPerTrade: string }>;
          minGross: string;
        }
      >;
    }
  >,
  {
    usdg: {
      mode: "eip3009" | "permit2" | "unknown";
      at: number | null;
      domain?: boolean;
      probe?: "ok" | "failed";
    };
  }
>;
type RawStats = Data<Out["stats"]["get"]>;
/** procs/stats.ts THRESHOLDS with their state. */
export type Threshold = Item<RawStats["thresholds"]>;
export type ThresholdMetric = Threshold["metric"];
/** procs/stats.ts. */
export type Stats = Narrow<RawStats, { phase: "pre-launch" | "launched" }>;
/** procs/geo.ts. The site shows `scope` as data, so any list of strings is accepted. */
export type Geo = Widen<Data<Out["geo"]["get"]>, { scope: readonly string[] }>;
/** procs/keys.ts keys.create. */
export type KeyCreated = Data<Out["keys"]["create"]>;
/** keys.ts link: the linked account, its tier and the link's expiry. */
export type KeyLinked = Data<Out["keys"]["link"]>;

type Msg<T extends DbStreamMessage["type"]> = Extract<DbStreamMessage, { type: T }>;
/** packages/db/src/notify.ts StreamMessage (the NOTIFY payloads, exactly the stream's server messages), plus
 *  stream.ts's heartbeat and error. Addresses and hashes are the indexer's checksummed hex; the void names are
 *  core's (settlement.voidReasonName). An error naming an unknown channel carries it. */
export type StreamMessage =
  | Narrow<Msg<"trade">, { market: Address; tx: Hex; owner: Address; builder: Address | null }>
  | Narrow<Msg<"prices">, { market: Address }>
  | Narrow<Msg<"market">, { market: Address; voidReason: ApiMarket["voidReason"] }>
  | Narrow<Msg<"settlement">, { token: Address; dayVoid: StatusSettlement["dayVoid"] }>
  | Msg<"pool">
  | Msg<"reorg">
  | { type: "heartbeat"; indexedBlock: number | null; headBlock: number | null }
  | { type: "error"; code: ErrorCode; message: string; channel?: string };
