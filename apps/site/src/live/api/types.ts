// The M5a API's wire shapes, as its code returns them (apps/api/src on the m5a branch: procs/*.ts, envelope.ts,
// trade/*.ts, stream.ts and packages/db/src/notify.ts). Where the M5a spec and its code differ, the code governs.
// Integers wider than 32 bits are decimal strings and timestamps are unix seconds (D30).
import type { proof } from "@closari/core";
import type { Address, Hex } from "viem";
export type Kind = "ABOVE" | "RANGE" | "UPDOWN";
export type MarketState = "TRADING" | "RESOLVED" | "VOIDED";
export type Tier = "NONE" | "C" | "B" | "A";
/** envelope.ts Meta: the blocks are null before the indexer has a cursor or the head is read. */
export type Meta = {
  apiVersion: "1";
  chainId: number;
  indexedBlock: number | null;
  headBlock: number | null;
};
export type Envelope<T> = { data: T; meta: Meta };
/** envelope.ts PageOf. */
export type Paged<T> = { data: T[]; nextCursor: string | null; meta: Meta };
export const ERROR_CODES = [
  "BAD_REQUEST",
  "NOT_FOUND",
  "API_KEY_INVALID",
  "STAKE_LINK_INVALID",
  "GEO_BLOCKED",
  "RATE_LIMITED",
  "MARKET_NOT_TRADING",
  "MARKET_HALTED",
  "AWAITING_OPEN",
  "CORPORATE_ACTION_STOP",
  "SIMULATION_REVERTED",
  "INTENT_EXPIRED",
  "USDG_MODE_CHANGED",
  "SIGNATURE_INVALID",
  "RELAY_DISABLED",
  "RELAY_ACCOUNT_CAP",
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
export type ErrorBody = {
  error: { code: ErrorCode; message: string; details?: Record<string, unknown> };
};

/** procs/encode.ts encodeMarket: the settlement rule in plain words (copy/rules.ts). */
export type MarketRule = { settlement: string; outcome: string; halt: string; void: string };
/** procs/encode.ts encodeMarket: a market as every endpoint shows it. */
export type ApiMarket = {
  address: Address;
  token: Address;
  /** The asset's ticker, or the token address when the asset row is missing. */
  ticker: string;
  date: string;
  dayId: number;
  /** The index in the factory's dayInfo markets: for ABOVE markets the strike template's position. */
  slot: number;
  kind: Kind;
  /** The number of outcomes. */
  outcomes: number;
  edges8: string[];
  /** Display only, one per edge (`shareEquivalentNote`). */
  edgesShareEquivalent8: string[];
  shareEquivalentNote: string;
  bWad: string;
  budget: string;
  multiplierSnapshot: string;
  priorWad: string[];
  baseFeeBps: number;
  rampMaxBps: number;
  /** The indexer's state; markets.get also sends the state read at the head (`live.state`). */
  state: MarketState;
  winner: number | null;
  voidReason: string | null;
  voidPricesWad: string[];
  settlePrice8: string | null;
  // The markets table holds these as not-null columns.
  createdTs: number;
  openTs: number;
  haltTs: number;
  closeTs: number;
  /** The prices after the last indexed trade, else the prior. */
  lastPricesWad: string[];
  volume: string;
  trades: number;
  rule: MarketRule;
};
/** procs/markets.ts markets.get: the market plus its state and prices read at the head block. */
export type ApiMarketDetail = ApiMarket & {
  live: { block: number; state: MarketState; pricesWad: string[] };
};
/** trade/quote.ts Quote. */
export type Quote = {
  block: number;
  blockTs: number;
  side: "buy" | "sell";
  outcome: number;
  shares: string;
  gross: string;
  fee: string;
  total: string;
  avgPriceWad: string;
  pricesWad: string[];
  /** Every outcome's price after the trade, computed off-chain. */
  priceAfterWad: string[];
  priceAfterSource: "offchain";
  discountBps: number;
  rampActive: boolean;
  haltTs: number;
};
export type HistoryInterval = "trade" | "1m" | "5m" | "15m" | "1h" | "1d";
/** procs/history.ts, interval "trade": one point per trade. */
export type HistoryTradePoint = {
  ts: number;
  block: number;
  tx: Hex;
  logIndex: number;
  pricesWad: string[];
};
/** procs/history.ts, bucketed intervals: per outcome, by index. An outcome with no row in a bucket is null. */
export type HistoryBucket = {
  ts: number;
  open: (string | null)[];
  high: (string | null)[];
  low: (string | null)[];
  close: (string | null)[];
};
export type History = {
  interval: HistoryInterval;
  outcomes: number;
  from: number;
  to: number;
  truncated: boolean;
  points: (HistoryTradePoint | HistoryBucket)[];
};
/** procs/markets.ts markets.trades. */
export type ApiTrade = {
  block: number;
  ts: number;
  tx: Hex;
  logIndex: number;
  owner: Address;
  outcome: number;
  side: "BUY" | "SELL";
  shares: string;
  gross: string;
  fee: string;
  builder: Address | null;
  pricesWad: string[];
};
/** trade/intent.ts IntentJson: every uint as a decimal string. */
export type TradeIntent = {
  market: Address;
  owner: Address;
  outcome: number;
  shares: string;
  maxTotal: string;
  deadline: string;
  builder: Address;
  salt: Hex;
};
export type BuildRequest = {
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
  salt?: Hex;
  mode?: "auto" | "eip3009" | "permit2" | "direct";
};
export type TypedDataJson = {
  domain: Record<string, unknown>;
  types: Record<string, { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
};
/** trade/build.ts BuildResult. The site never sends `direct` or `approve`: it encodes its own calls. */
export type BuildResponse = {
  intentId: Hex;
  mode: "eip3009" | "permit2" | "direct";
  intent: TradeIntent;
  quote: Quote;
  typedData: TypedDataJson | null;
  witnessTypeString: string | null;
  direct: { to: Address; data: Hex; value: "0"; gas: string };
  approve: { to: Address; data: Hex; spender: Address; amount: string } | null;
  fundsChecked: boolean;
  gasSource: "estimate" | "fallback";
};
export type RelayResponse = { relayId: number; txHash: Hex };
export type RelayStatus = "sent" | "mined" | "reverted" | "dropped" | "superseded";
/** procs/intents.ts: what the API knows about one built intent and its relay. */
export type IntentStatus = {
  intentId: Hex;
  owner: Address;
  market: Address;
  mode: "eip3009" | "permit2" | "direct";
  deadline: number | null;
  stored: boolean;
  modeCurrent: boolean | null;
  executed: boolean | null;
  relay: {
    relayId: number;
    txHash: Hex | null;
    status: RelayStatus;
    errorCode: string | null;
    createdAt: number;
  } | null;
};
/** procs/positions.ts encodePosition. */
export type Position = {
  market: Address;
  ticker: string | null;
  date: string;
  kind: Kind;
  state: MarketState;
  winner: number | null;
  voidReason: string | null;
  haltTs: number;
  outcome: number;
  shares: string;
  feesPaid: string;
  netPaid: string;
  netPaidNote: string;
};
/** procs/positions.ts claimables: read live, only amounts above 0. */
export type ClaimableEntry = { market: Address; amount: string };
export type DeferredClaim = { market: Address; amount: string; block: number };
/** procs/positions.ts positions.get: positions with shares above 0. */
export type Positions = {
  account: Address;
  positions: Position[];
  claimable: ClaimableEntry[];
  deferred: DeferredClaim[];
};
/** procs/accounts.ts: `result` is final for final markets, else an estimate at the latest prices. */
export type PnlRow = {
  market: Address;
  paid: string;
  received: string;
  claimed: string;
  claimStatus: string | null;
  result: string | null;
  basis: "FINAL" | "ESTIMATE";
};
/** procs/accounts.ts queuedRequests: unprocessed requests the account owns or receives. */
export type LpRequest = {
  id: string;
  owner: Address;
  receiver: Address | null;
  shares: string;
  requestedAt: number | null;
  detailsUnavailable: boolean;
};
/** procs/accounts.ts accounts.get. `positions` includes rows whose shares are 0. */
export type Account = {
  account: Address;
  positions: Position[];
  claimable: ClaimableEntry[];
  pnl: PnlRow[];
  staking: {
    matureOf: string;
    pendingOf: { amount: string; since: number };
    discountBps: number;
    tier: number;
  };
  lp: {
    balance: string;
    valueAtNavInstant: string;
    valueAtNavDeposit: string;
    owedWithdrawal: string;
  };
  queuedRequests: LpRequest[];
  /** Relays counted today (UTC) for this account; the cap is in Status.relay.caps.perAccount. */
  relaysToday: number;
};
export type PoolChange = {
  since: number;
  navPerShareInstant: { before: string; now: string; changeBps: number | null };
  navPerShareDeposit: { before: string; now: string; changeBps: number | null };
};
/** procs/pool.ts. */
export type Pool = {
  block: number;
  freeCash: string;
  reserved: string;
  navInstant: string;
  navDeposit: string;
  totalSupply: string;
  navPerShareInstant: string | null; // NAV x 1e6 / totalSupply; null when supply is 0
  navPerShareDeposit: string | null;
  limits: { maxBudgetBps: number; maxReservedBps: number; exitFeeBps: number };
  queue: {
    head: string;
    length: string;
    queuedShares: string;
    estimate: string;
    owedTotal: string;
  };
  depositFreezeFrom: number | null;
  changes: {
    days7: PoolChange | null;
    days30: PoolChange | null;
    sinceStart: PoolChange | null;
    note: string; // the API's fixed sentence: past changes, not annualised, not a forecast
  };
};
/** procs/builders.ts. */
export type BuilderInfo = {
  builder: Address;
  accruals: {
    market: Address;
    fees: string;
    amount: string;
    claimed: boolean;
    distributed: boolean;
  }[];
  /** Markets FeeRouter.claimBuilder can pay now. */
  claimable: Address[];
  call: { to: Address; data: Hex; value: "0" } | null;
};
// The bundle as M5a's core serves it (packages/core/src/proof/types.ts on m5a): a price is null only when none was
// ever submitted, diffBps is a decimal string and recomputeOk is null when no recompute ran.
type WireSide = Omit<proof.SideResult, "price8" | "conf8"> & {
  price8: string | null;
  conf8: string | null;
};
export type Verification = Omit<proof.Verification, "recomputeOk"> & {
  recomputeOk: boolean | null;
  trust?: string;
};
/** procs/settlements.ts: the stored bundle plus the indexer's summary row. */
export type Settlement = Omit<proof.Bundle, "close" | "open" | "crossCheck" | "verification"> & {
  close: WireSide;
  open: WireSide | null;
  crossCheck: Omit<proof.CrossCheckInfo, "diffBps"> & { diffBps: string | null };
  verification: Verification | null;
  summary: {
    level: number;
    verifyOk: boolean;
    recomputeOk: boolean;
    bytesUnavailable: boolean;
    builtBlock: number;
  };
};
/** procs/status.ts alerts. */
export type AlertRow = {
  key: string;
  code: string;
  severity: "info" | "warn" | "critical";
  source: string;
  since: number;
  lastSeen: number;
  count: number;
  resolvedAt: number | null;
};
export type StatusSettlement = {
  token: Address;
  ticker: string | null;
  date: string;
  tier: Tier;
  final: boolean;
  dayVoid: string;
  proofLevel: 0 | 1 | 2 | 3 | null;
  recomputeMatches: boolean | null; // null: not recomputed, or the proof is unverifiable
};
/** procs/status.ts. */
export type Status = {
  indexer: {
    cursor: number | null;
    heads: { primary: number | null; secondary: number | null };
    lagBlocks: number | null;
    lagSeconds: number | null;
    lastReconcile: number | null;
    lastMonitor: number | null;
    schemaVersion: number;
    halted: unknown;
  };
  alerts: { open: AlertRow[]; resolved7d: AlertRow[] };
  settlement: StatusSettlement[];
  /** trade/usdg.ts state "usdg.mode": "unknown" until the first probe. */
  usdg: {
    mode: "eip3009" | "permit2" | "unknown";
    at: number | null;
    domain?: boolean;
    probe?: "ok" | "failed";
  };
  relay: {
    enabled: boolean;
    paused: boolean;
    today: { trades: number; feeWei: string };
    // config.ts holds both as bigints, so enc.big never gives null here.
    caps: { perAccount: number; trades: number; gasWei: string; maxGasPerTrade: string };
  };
  geofence: { mode: "off" | "header" | "strict" };
  builds: { indexer: string | null; api: string | null };
};
export type ThresholdMetric = "uniqueWallets" | "cumulativeVolume" | "activeMarkets7dAvg";
/** procs/stats.ts THRESHOLDS with their state. */
export type Threshold = {
  metric: ThresholdMetric;
  offsetDays: number;
  threshold: number | string;
  date: string | null;
  status: "PRE_LAUNCH" | "PENDING" | "PASS" | "MISS";
  valueAtDate: string | null;
};
/** procs/stats.ts. */
export type Stats = {
  phase: "pre-launch" | "launched";
  from: string;
  value: { uniqueWallets: number; cumulativeVolume: string; activeMarkets7dAvg: number };
  thresholds: Threshold[];
  activeMarketsByDay: { date: string; active: number }[];
  safety: {
    dayVoidRate: { date: string; rate: number }[];
    threeDayRule: boolean;
    voidLossWindows: { from: string; budget: string; loss: string; over25: boolean }[];
    alerts: Record<string, number>;
    recomputeMismatches: number;
  };
};
/** procs/geo.ts. */
export type Geo = {
  country: string | null;
  region: string | null;
  blocked: boolean;
  reason: "country" | "region" | "asn" | "noCountry" | null;
  mode: "off" | "header" | "strict";
  scope: string[];
  open: string;
  note: string;
};
/** procs/keys.ts keys.create. */
export type KeyCreated = { key: string; prefix: string; note: string };
/** keys.ts link: the linked account, its tier and the link's expiry. */
export type KeyLinked = { account: Address; tier: number; expiresAt: number };
/** packages/db/src/notify.ts StreamMessage, plus stream.ts's heartbeat and error. */
export type StreamMessage =
  | {
      type: "trade";
      market: Address;
      block: number;
      ts: number;
      tx: Hex;
      logIndex: number;
      owner: Address;
      outcome: number;
      isBuy: boolean;
      shares: string;
      gross: string;
      fee: string;
      builder: Address | null;
      pricesWad: string[];
    }
  | { type: "prices"; market: Address; block: number; ts: number; pricesWad: string[] }
  | {
      type: "market";
      market: Address;
      block: number;
      state: MarketState;
      winner: number | null;
      voidReason: string | null;
      voidPricesWad: string[];
    }
  | {
      type: "settlement";
      token: Address;
      ticker: string;
      dayId: number;
      kind: "close" | "open";
      tier: Tier;
      final: boolean;
      dayVoid: string;
      price8: string;
      block: number;
    }
  | {
      type: "pool";
      block: number;
      freeCash: string;
      reserved: string;
      navInstant: string;
      navDeposit: string;
      totalSupply: string;
    }
  | { type: "reorg"; fromBlock: number }
  | { type: "heartbeat"; indexedBlock: number | null; headBlock: number | null }
  | { type: "error"; code: ErrorCode; message: string };
