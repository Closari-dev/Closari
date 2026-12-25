import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";
import { address, big, hex, uint } from "./types.ts";

const tz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const num = (name: string) => bigint(name, { mode: "number" });
const i64 = (name: string) => bigint(name, { mode: "bigint" });
/** Columns every chain-event row carries (spec §5): block, block hash, tx, log index, block time. */
const evt = () => ({
  block: num("block").notNull(),
  blockHash: hex("block_hash").notNull(),
  tx: hex("tx").notNull(),
  logIndex: integer("log_index").notNull(),
  ts: tz("ts").notNull(),
});
type Json = Record<string, unknown>;

export const indexerMeta = pgTable(
  "indexer_meta",
  {
    id: smallint("id").primaryKey(),
    chainId: integer("chain_id").notNull(),
    factory: address("factory").notNull(),
    startBlock: num("start_block").notNull(),
    schemaVersion: integer("schema_version").notNull(),
    /** By name; `clsr` is null until the staking contract is deployed. */
    contracts: jsonb("contracts").$type<Record<string, string | null>>().notNull(),
    createdAt: tz("created_at").notNull().defaultNow(),
  },
  () => [check("indexer_meta_single_row", sql`id = 1`)],
);

export const indexerCursor = pgTable("indexer_cursor", {
  stream: text("stream").primaryKey(),
  block: num("block").notNull(),
  hash: hex("hash").notNull(),
  updatedAt: tz("updated_at").notNull().defaultNow(),
});

export const blockHashes = pgTable("block_hashes", {
  number: num("number").primaryKey(),
  hash: hex("hash").notNull(),
  ts: tz("ts").notNull(),
});

/** SessionSet, SkipSet, AssetSet and every config event of spec §5.1 (`args` holds the decoded event). */
export const configEvents = pgTable(
  "config_events",
  {
    ...evt(),
    contract: address("contract").notNull(),
    kind: text("kind").notNull(),
    args: jsonb("args").$type<Json>().notNull(),
  },
  (t) => [
    index("config_events_block").on(t.block),
    unique("config_events_tx_log").on(t.tx, t.logIndex),
    index("config_events_kind").on(t.kind, t.block),
  ],
);

export const assets = pgTable("assets", {
  token: address("token").primaryKey(),
  ticker: text("ticker").notNull().unique(),
  tickerSource: text("ticker_source").notNull(),
  /** `token` is what our contracts call the stock. On Base that is a view, and this is the stock token behind it; null: `token`
   *  is the stock token itself. */
  stockToken: address("stock_token"),
  clFeed: address("cl_feed").notNull(),
  tieBandBps: integer("tie_band_bps").notNull(),
  tickPrice8: i64("tick_price8").notNull(),
  budgetAbove: uint("budget_above").notNull(),
  budgetRange: uint("budget_range").notNull(),
  volBps: integer("vol_bps").notNull(),
  listed: boolean("listed").notNull(),
  assetBlock: num("asset_block").notNull(),
});

export const calendarDays = pgTable("calendar_days", {
  dayId: integer("day_id").primaryKey(),
  openTs: tz("open_ts"),
  closeTs: tz("close_ts"),
  earlyClose: boolean("early_close").notNull().default(false),
  onchain: boolean("onchain").notNull().default(false),
  skipped: jsonb("skipped").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  listed: boolean("listed").notNull().default(false),
});

export const listings = pgTable(
  "listings",
  {
    ...evt(),
    token: address("token").notNull(),
    dayId: integer("day_id").notNull(),
    refPrice8: i64("ref_price8").notNull(),
    multiplier: uint("multiplier").notNull(),
    /** The day's tie band (DayInfo.tieBandBps); null when dayInfo could not be read. */
    tieBandBps: integer("tie_band_bps"),
    /** The feed round the reference came from (DayListed.refRoundId). */
    refRoundId: uint("ref_round_id").notNull(),
    clFeed: address("cl_feed"),
    createdTs: tz("created_ts"),
    openTs: tz("open_ts"),
    closeTs: tz("close_ts"),
    /** True when dayInfo could not be read (state gone, or a zero struct): the factory's columns above are null. */
    readsUnavailable: boolean("reads_unavailable").notNull().default(false),
    markets: jsonb("markets").$type<string[]>().notNull(),
    skipped: jsonb("skipped").$type<{ slot: number; reason: number; label: string }[]>().notNull(),
  },
  (t) => [
    index("listings_block").on(t.block),
    primaryKey({ columns: [t.token, t.dayId] }),
    unique("listings_tx_log").on(t.tx, t.logIndex),
  ],
);

export const marketSkips = pgTable(
  "market_skips",
  {
    ...evt(),
    token: address("token").notNull(),
    dayId: integer("day_id").notNull(),
    slot: smallint("slot").notNull(),
    reason: smallint("reason").notNull(),
    label: text("label").notNull(),
  },
  (t) => [
    index("market_skips_block").on(t.block),
    unique("market_skips_tx_log").on(t.tx, t.logIndex),
    index("market_skips_day").on(t.token, t.dayId),
  ],
);

export const markets = pgTable(
  "markets",
  {
    address: address("address").primaryKey(),
    ...evt(),
    token: address("token").notNull(),
    dayId: integer("day_id").notNull(),
    slot: smallint("slot").notNull(),
    kind: smallint("kind").notNull(),
    n: smallint("n").notNull(),
    edgesPrice8: jsonb("edges_price8").$type<string[]>().notNull(),
    bWad: uint("b_wad").notNull(),
    budget: uint("budget").notNull(),
    multiplier: uint("multiplier").notNull(),
    priorWad: jsonb("prior_wad").$type<string[]>().notNull(),
    baseFeeBps: integer("base_fee_bps").notNull(),
    rampMaxBps: integer("ramp_max_bps").notNull(),
    createdTs: tz("created_ts").notNull(),
    openTs: tz("open_ts").notNull(),
    haltTs: tz("halt_ts").notNull(),
    closeTs: tz("close_ts").notNull(),
    state: smallint("state").notNull().default(0),
    winner: smallint("winner"),
    voidReason: smallint("void_reason"),
    voidPricesWad: jsonb("void_prices_wad").$type<string[]>(),
    settlePrice8: i64("settle_price8"),
    finalBlock: num("final_block"),
    swept: boolean("swept").notNull().default(false),
    sweptToPool: uint("swept_to_pool"),
    feesPulled: uint("fees_pulled"),
  },
  (t) => [
    index("markets_block").on(t.block),
    index("markets_day_state").on(t.dayId, t.state),
    index("markets_token_day").on(t.token, t.dayId),
    unique("markets_tx_log_slot").on(t.tx, t.logIndex, t.slot),
  ],
);

/** A market's Resolved, Voided and Swept (args: winner, settlePrice8 | reason, voidPricesWad; claimables at final). */
export const marketEvents = pgTable(
  "market_events",
  {
    ...evt(),
    market: address("market").notNull(),
    kind: text("kind").notNull(),
    args: jsonb("args").$type<Json>().notNull(),
  },
  (t) => [
    index("market_events_block").on(t.block),
    unique("market_events_tx_log").on(t.tx, t.logIndex),
    index("market_events_market").on(t.market),
  ],
);

export const trades = pgTable(
  "trades",
  {
    ...evt(),
    market: address("market").notNull(),
    owner: address("owner").notNull(),
    outcome: smallint("outcome").notNull(),
    isBuy: boolean("is_buy").notNull(),
    shares: uint("shares").notNull(),
    gross: uint("gross").notNull(),
    fee: uint("fee").notNull(),
    builder: address("builder"),
    pricesWad: jsonb("prices_wad").$type<string[]>().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.ts, t.tx, t.logIndex] }),
    index("trades_market_ts").on(t.market, t.ts.desc()),
    index("trades_owner_ts").on(t.owner, t.ts.desc()),
    index("trades_market_owner").on(t.market, t.owner),
    index("trades_builder_market").on(t.builder, t.market),
    index("trades_block").on(t.block),
  ],
);

export const pricePoints = pgTable(
  "price_points",
  {
    ts: tz("ts").notNull(),
    market: address("market").notNull(),
    outcome: smallint("outcome").notNull(),
    priceWad: uint("price_wad").notNull(),
    tradeTx: hex("trade_tx").notNull(),
    logIndex: integer("log_index").notNull(),
    block: num("block").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.ts, t.tradeTx, t.logIndex, t.outcome] }),
    index("price_points_market").on(t.market, t.outcome, t.ts),
    index("price_points_block").on(t.block),
  ],
);

export const positions = pgTable(
  "positions",
  {
    market: address("market").notNull(),
    owner: address("owner").notNull(),
    outcome: smallint("outcome").notNull(),
    shares: uint("shares").notNull(),
    feesPaid: uint("fees_paid").notNull(),
    netPaid: big("net_paid").notNull(),
    lastBlock: num("last_block").notNull(),
    checkedBlock: num("checked_block"),
  },
  (t) => [
    primaryKey({ columns: [t.market, t.owner, t.outcome] }),
    index("positions_owner").on(t.owner),
  ],
);

export const pnl = pgTable(
  "pnl",
  {
    market: address("market").notNull(),
    account: address("account").notNull(),
    paid: uint("paid").notNull(),
    received: uint("received").notNull(),
    claimed: uint("claimed").notNull(),
    claimStatus: text("claim_status"),
    resultAtFinal: big("result_at_final"),
  },
  (t) => [primaryKey({ columns: [t.market, t.account] }), index("pnl_account").on(t.account)],
);

export const claims = pgTable(
  "claims",
  {
    market: address("market").notNull(),
    account: address("account").notNull(),
    amount: uint("amount").notNull(),
    status: text("status").notNull(),
    tx: hex("tx").notNull(),
    block: num("block").notNull(),
  },
  (t) => [primaryKey({ columns: [t.market, t.account] }), index("claims_account").on(t.account)],
);

export const claimEvents = pgTable(
  "claim_events",
  {
    ...evt(),
    market: address("market").notNull(),
    account: address("account").notNull(),
    kind: text("kind").notNull(),
    amount: uint("amount").notNull(),
  },
  (t) => [
    index("claim_events_block").on(t.block),
    unique("claim_events_tx_log").on(t.tx, t.logIndex),
    index("claim_events_ma").on(t.market, t.account),
  ],
);

export const settlements = pgTable(
  "settlements",
  {
    token: address("token").notNull(),
    dayId: integer("day_id").notNull(),
    kind: smallint("kind").notNull(), // always 0, the close (1 was the retired open)
    price8: i64("price8"),
    /** From the day's CloseSettled (null for a day that expired): the close round and what the oracle saw. */
    roundId: uint("round_id"),
    answer: big("answer"),
    updatedAt: tz("updated_at"),
    latestRoundId: uint("latest_round_id"),
    settler: address("settler"),
    dayVoid: smallint("day_void").notNull().default(0),
    final: boolean("final").notNull(),
    finalKind: text("final_kind"),
    finalTx: hex("final_tx"),
    finalBlock: num("final_block"),
  },
  (t) => [
    primaryKey({ columns: [t.token, t.dayId, t.kind] }),
    index("settlements_day").on(t.dayId),
  ],
);

export const settlementFinals = pgTable(
  "settlement_finals",
  {
    ...evt(),
    token: address("token").notNull(),
    dayId: integer("day_id").notNull(),
    kind: smallint("kind").notNull(),
    price8: i64("price8").notNull(),
    dayVoid: smallint("day_void").notNull(),
  },
  (t) => [
    index("settlement_finals_block").on(t.block),
    unique("settlement_finals_tx_log").on(t.tx, t.logIndex),
    index("settlement_finals_day").on(t.token, t.dayId),
  ],
);

/** CloseSettled (Chainlink settlement spec §10.1): one row per settled day; `sender` is the settler (tx.from). */
export const closeSettlements = pgTable(
  "close_settlements",
  {
    ...evt(),
    token: address("token").notNull(),
    dayId: integer("day_id").notNull(),
    roundId: uint("round_id").notNull(),
    answer: big("answer").notNull(),
    updatedAt: tz("updated_at"),
    latestRoundId: uint("latest_round_id").notNull(),
    dayVoid: smallint("day_void").notNull(),
    sender: address("sender").notNull(),
  },
  (t) => [
    index("close_settlements_block").on(t.block),
    unique("close_settlements_tx_log").on(t.tx, t.logIndex),
    index("close_settlements_day").on(t.token, t.dayId),
  ],
);

/** The evidence rounds of a final day (spec §11.4), read through the proxy when its bundle is built: the close round,
 *  the round after it, the latest round at settlement and the next phase's earliest round. `block` is the DayFinal
 *  block, so a reorg from there deletes them with the bundle. */
export const closeRounds = pgTable(
  "close_rounds",
  {
    token: address("token").notNull(),
    dayId: integer("day_id").notNull(),
    role: text("role").notNull(),
    roundId: uint("round_id").notNull(),
    answer: big("answer").notNull(),
    startedAt: tz("started_at"),
    updatedAt: tz("updated_at"),
    block: num("block").notNull(),
    fetchedAt: tz("fetched_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.token, t.dayId, t.role] }),
    index("close_rounds_block").on(t.block),
    check("close_rounds_role", sql`role in ('close', 'next', 'latest', 'phaseFirst')`),
  ],
);

export const settlementActions = pgTable(
  "settlement_actions",
  {
    ...evt(),
    action: text("action").notNull(),
    token: address("token"),
    dayId: integer("day_id"),
    market: address("market"),
    sender: address("sender").notNull(),
    gasUsed: num("gas_used").notNull(),
  },
  (t) => [
    index("settlement_actions_block").on(t.block),
    unique("settlement_actions_tx_log").on(t.tx, t.logIndex),
    index("settlement_actions_day").on(t.token, t.dayId),
  ],
);

export const proofBundles = pgTable(
  "proof_bundles",
  {
    token: address("token").notNull(),
    dayId: integer("day_id").notNull(),
    block: num("block").notNull(), // the DayFinal block: a reorg from there deletes the bundle
    bundle: jsonb("bundle").$type<Json>().notNull(),
    level: smallint("level").notNull(),
    verifyOk: boolean("verify_ok").notNull(),
    /** null: no recompute ran (an incomplete bundle); false is a recompute that differs from the chain. */
    recomputeOk: boolean("recompute_ok"),
    /** Which reads verified it: "none" (the record alone), "current" (rounds at current state), "archive" (also the
     *  settlement block). */
    rpc: text("rpc").notNull().default("none"),
    builtBlock: num("built_block").notNull(),
    builtAt: tz("built_at").notNull().defaultNow(),
  },
  (t) => [index("proof_bundles_block").on(t.block), primaryKey({ columns: [t.token, t.dayId] })],
);

export const poolEvents = pgTable(
  "pool_events",
  {
    ...evt(),
    kind: text("kind").notNull(),
    account: address("account"),
    receiver: address("receiver"),
    market: address("market"),
    assets: uint("assets"),
    shares: uint("shares"),
    exitFee: uint("exit_fee"),
    budget: uint("budget"),
    requestId: uint("request_id"),
    requestedAt: tz("requested_at"),
    /** True when requests(id) could not be read (deleted or state gone): receiver and requested_at are null. */
    readsUnavailable: boolean("reads_unavailable").notNull().default(false),
  },
  (t) => [
    index("pool_events_block").on(t.block),
    unique("pool_events_tx_log").on(t.tx, t.logIndex),
    index("pool_events_kind").on(t.kind, t.block),
    index("pool_events_request").on(t.requestId),
  ],
);

export const poolSnapshots = pgTable(
  "pool_snapshots",
  {
    ts: tz("ts").notNull(),
    readBlock: num("read_block").notNull(),
    trigger: text("trigger").notNull(), // event | tick
    freeCash: uint("free_cash"),
    reserved: uint("reserved"),
    navInstant: uint("nav_instant"),
    navDeposit: uint("nav_deposit"),
    totalSupply: uint("total_supply"),
    queuedShares: uint("queued_shares"),
    owedTotal: uint("owed_total"),
    sumWorst: uint("sum_worst"),
    sumBest: uint("sum_best"),
    tradedLive: uint("traded_live"),
    missing: boolean("missing").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.ts, t.readBlock, t.trigger] }),
    index("pool_snapshots_read_block").on(t.readBlock),
  ],
);

export const withdrawRequests = pgTable("withdraw_requests", {
  id: uint("id").primaryKey(),
  owner: address("owner").notNull(),
  /** Null only when requests(id) could not be read and no WithdrawDeferred names the receiver. */
  receiver: address("receiver"),
  shares: uint("shares").notNull(),
  /** Null when requests(id) could not be read (`reads_unavailable`). */
  requestedAt: tz("requested_at"),
  processedAssets: uint("processed_assets"),
  processedBlock: num("processed_block"),
  deferred: boolean("deferred").notNull().default(false),
  /** The WithdrawQueued row was stored flagged: requests(id) was already gone when it was read. */
  readsUnavailable: boolean("reads_unavailable").notNull().default(false),
  block: num("block").notNull(),
});

export const feeDistributions = pgTable(
  "fee_distributions",
  {
    market: address("market").primaryKey(),
    ...evt(),
    total: uint("total").notNull(),
    toPool: uint("to_pool").notNull(),
    toTreasury: uint("to_treasury").notNull(),
    toBounty: uint("to_bounty").notNull(),
    toBuilders: uint("to_builders").notNull(),
    builderlessToPool: uint("builderless_to_pool").notNull(),
  },
  (t) => [index("fee_distributions_block").on(t.block)],
);

export const builderAccruals = pgTable(
  "builder_accruals",
  {
    builder: address("builder").notNull(),
    market: address("market").notNull(),
    fees: uint("fees").notNull(),
    amount: uint("amount").notNull(),
    claimed: boolean("claimed").notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.builder, t.market] })],
);

export const routerEvents = pgTable(
  "router_events",
  {
    ...evt(),
    kind: text("kind").notNull(),
    account: address("account"),
    amount: uint("amount"),
    requested: uint("requested"),
    args: jsonb("args").$type<Json>().notNull(),
  },
  (t) => [
    index("router_events_block").on(t.block),
    unique("router_events_tx_log").on(t.tx, t.logIndex),
    index("router_events_kind").on(t.kind, t.account),
  ],
);

export const stakingEvents = pgTable(
  "staking_events",
  {
    ...evt(),
    kind: text("kind").notNull(),
    account: address("account"),
    amount: uint("amount"),
    args: jsonb("args").$type<Json>().notNull(),
  },
  (t) => [
    index("staking_events_block").on(t.block),
    unique("staking_events_tx_log").on(t.tx, t.logIndex),
  ],
);

const alertColumns = () => ({
  key: text("key").primaryKey(),
  code: text("code").notNull(),
  severity: text("severity").notNull(),
  source: text("source").notNull(),
  msg: text("msg").notNull(),
  detail: jsonb("detail").$type<Json>().notNull(),
  firstSeen: tz("first_seen").notNull(),
  lastSeen: tz("last_seen").notNull(),
  count: integer("count").notNull(),
  resolvedAt: tz("resolved_at"),
});
const stateColumns = () => ({
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedAt: tz("updated_at").notNull().defaultNow(),
});

/** Of the indexer and its monitor. The API reads both and writes neither: the watch of the timelock keeps its place in
 *  one and speaks through the other, and a break-in at the public API must not reach them. */
export const alerts = pgTable("alerts", alertColumns(), (t) => [
  index("alerts_open").on(t.resolvedAt, t.severity),
]);
export const serviceState = pgTable("service_state", stateColumns());

/** The API's own: its alerts, the relay's pause and the USDG probe's result. */
export const apiAlerts = pgTable("api_alerts", alertColumns(), (t) => [
  index("api_alerts_open").on(t.resolvedAt, t.severity),
]);
export const apiState = pgTable("api_state", stateColumns());
