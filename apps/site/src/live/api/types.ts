import type { proof } from "@closari/core";
import type { Address, Hex } from "viem";
export type Kind = "ABOVE" | "RANGE" | "UPDOWN";
export type MarketState = "TRADING" | "RESOLVED" | "VOIDED";
export type Tier = "NONE" | "C" | "B" | "A";
export type Meta = { apiVersion: "1"; chainId: number; indexedBlock: number; headBlock: number };
export type Envelope<T> = { data: T; meta: Meta };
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
export type ApiMarket = {
  address: Address;
  token: Address;
  ticker: string;
  date: string;
  dayId: number;
  index: number;
  kind: Kind;
  n: number;
  edges8: string[];
  refPrice8: string;
  multiplierSnapshot: string;
  shareEquivalents8: string[]; // display only, one per edge
  bWad: string;
  budget: string;
  baseFeeBps: number;
  rampMaxBps: number;
  state: MarketState;
  pricesWad: string[];
  lastTradeBlock: number | null;
  volume: string;
  openTs: number;
  closeTs: number;
  haltTs: number;
  winner: number | null;
  voidReason: string | null;
  voidPricesWad: string[];
  settlePrice8: string | null;
  rule: string; // the settlement and void rule in one sentence (M5a §8.1)
};
export type ApiMarketDetail = ApiMarket & {
  block: number;
  blockTs: number;
  awaitingOpen: boolean;
  rampActive: boolean;
};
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
  priceAfterWad: string;
  priceAfterSource: "offchain";
  discountBps: number;
  rampActive: boolean;
  haltTs: number;
};
export type HistoryPoint = { ts: number; pricesWad: string[] };
export type ApiTrade = {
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
  builder: Address;
  pricesWad: string[];
};
export type TradeIntent = {
  market: Address;
  owner: Address;
  outcome: number;
  shares: string;
  maxTotal: string;
  deadline: number;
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
export type BuildResponse = {
  intentId: Hex;
  mode: "eip3009" | "permit2" | "direct";
  intent: TradeIntent;
  quote: Quote;
  block: number;
  typedData: TypedDataJson | null;
  direct: {
    to: Address;
    data: Hex;
    value: "0";
    gas: string;
    approve: { to: Address; data: Hex; gas: string } | null;
  } | null;
};
export type RelayResponse = { relayId: number; txHash: Hex };
export type RelayStatus = "sent" | "mined" | "reverted" | "dropped" | "superseded";
/** GET /v1/intents/:intentId: what the API knows about one built intent and its relay. */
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
export type Position = {
  market: Address;
  ticker: string;
  date: string;
  kind: Kind;
  outcome: number;
  shares: string;
  markWad: string | null;
  markIsEstimate: boolean;
  state: MarketState;
  haltTs: number;
};
export type ClaimableEntry = {
  market: Address;
  ticker: string;
  date: string;
  amount: string;
  status: "claimable" | "deferred";
};
export type Positions = { account: Address; positions: Position[]; claimable: ClaimableEntry[] };
export type PnlRow = {
  market: Address;
  ticker: string;
  date: string;
  paid: string;
  received: string;
  claimed: string;
  resultAtFinal: string | null;
};
export type LpRequest = {
  id: number;
  shares: string;
  requestedAt: number;
  processed: boolean;
  assets: string | null;
  deferred: boolean;
};
export type Account = Positions & {
  pnl: PnlRow[];
  staking: {
    mature: string;
    pending: string;
    pendingSince: number | null;
    discountBps: number;
    tier: 0 | 1 | 2 | 3;
  };
  lp: {
    shares: string;
    valueAtInstant: string;
    valueAtDeposit: string;
    owedWithdrawal: string;
    requests: LpRequest[];
  };
  relaysToday: { used: number; cap: number };
};
export type PoolChange = {
  since: number;
  navPerShareInstant: { before: string; now: string; changeBps: number | null };
  navPerShareDeposit: { before: string; now: string; changeBps: number | null };
};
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
export type BuilderInfo = {
  builder: Address;
  accruals: {
    market: Address;
    ticker: string;
    date: string;
    fees: string;
    amount: string;
    claimed: boolean;
    claimable: boolean;
  }[];
};
export type Settlement = proof.Bundle; // M5a §6.6; `verification` is the server's result
export type AlertRow = {
  code: string;
  severity: "info" | "warn" | "critical";
  since: number;
  lastSeen: number;
  count: number;
  resolvedAt: number | null;
};
export type Status = {
  indexer: {
    cursor: number;
    heads: { primary: number; secondary: number | null };
    lagBlocks: number;
    lagSeconds: number;
    lastReconcile: number | null;
    lastMonitorRun: number | null;
    schemaVersion: number;
  };
  alerts: { open: AlertRow[]; resolved: AlertRow[] };
  settlements: {
    date: string;
    ticker: string;
    tier: Tier;
    final: boolean;
    dayVoid: string;
    proofLevel: 0 | 1 | 2 | 3 | null;
    recomputeMatches: boolean | null; // null: not recomputed, or the proof is unverifiable
    ok?: boolean | null; // read this, not only proofLevel
  }[];
  usdg: { mode: "eip3009" | "permit2"; lastProbe: number | null };
  relay: {
    enabled: boolean;
    paused: boolean;
    today: { trades: number; feeWei: string };
    caps: { perAccount: number; trades: number; gasWei: string; maxGasPerTrade: string };
  };
  geofence: { mode: "off" | "header" | "strict" };
  builds: { indexer: string | null; api: string | null };
};
export type StatsDay = {
  date: string;
  uniqueWallets: number;
  volume: string;
  activeMarkets: number;
  dayVoidBps: number | null;
};
export type Threshold = {
  name: "uniqueWallets" | "cumulativeVolume" | "activeMarkets7d";
  target: string;
  date: string | null;
  value: string;
  result: "pending" | "pass" | "miss";
};
export type Stats = {
  phase: "pre-launch" | "launched";
  launchDate: string | null;
  days: StatsDay[];
  thresholds: Threshold[];
  safety: {
    dayVoid3d: boolean;
    voidLoss5dBps: number | null;
    i1: number;
    i2: number;
    i7: number;
    recomputeMismatches: number;
  };
};
export type Geo = {
  country: string | null;
  blocked: boolean;
  mode: "off" | "header" | "strict";
  scope: string[];
};
export type KeyCreated = { key: string; prefix: string };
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
      builder: Address;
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
  | { type: "heartbeat"; indexedBlock: number; headBlock: number }
  | { type: "error"; code: ErrorCode; message: string };
