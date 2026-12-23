/** Event tables: every row has `block`; a reorg deletes from the fork block (spec §6.4). */
export const EVENT_TABLES = [
  "config_events",
  "listings",
  "market_skips",
  "markets",
  "market_events",
  "trades",
  "price_points",
  "claim_events",
  "close_settlements",
  "settlement_finals",
  "settlement_actions",
  "close_rounds",
  "proof_bundles",
  "pool_events",
  "fee_distributions",
  "router_events",
  "staking_events",
] as const;
/** State tables: recomputed from event rows for the touched keys. */
export const STATE_TABLES = [
  "assets",
  "calendar_days",
  "positions",
  "pnl",
  "claims",
  "settlements",
  "withdraw_requests",
  "builder_accruals",
] as const;
export const CHAIN_TABLES = [
  ...EVENT_TABLES,
  ...STATE_TABLES,
  "pool_snapshots",
  "block_hashes",
  "indexer_cursor",
  "indexer_meta",
] as const;
export const API_TABLES = ["api_keys", "api_key_links", "trade_intents", "relays"] as const;
/** The API's alerts and settings. Not in the nightly backup: they say how a running service is. */
export const API_STATE_TABLES = ["api_alerts", "api_state"] as const;
/** The same of the indexer and its monitor. The API must not be able to write them. */
export const SHARED_TABLES = ["alerts", "service_state"] as const;
/** What a reorg deletes from the fork block: every event table by `block`, and `pool_snapshots` by `read_block`. */
export const REORG_DELETES: readonly { table: string; column: string }[] = [
  ...EVENT_TABLES.map((table) => ({ table, column: "block" })),
  { table: "pool_snapshots", column: "read_block" },
];
/** The Timescale hypertables (partitioned by `ts`): a reorg delete on them also bounds `ts`, so old chunks are
 *  excluded instead of scanned or decompressed. */
export const HYPERTABLES = ["pool_snapshots", "price_points", "trades"] as const;
