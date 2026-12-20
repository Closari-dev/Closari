-- Timescale objects (spec §5.3). Hand-written; applied after 0000_init in one transaction. Role grants live in grants.sql.
-- price_1m: open and close follow (block, log_index), not ts, because several trades share a block (log_index < 1e6).
-- The refresh policy has start_offset NULL so invalidations from backfilled or resynced history are processed.
CREATE EXTENSION IF NOT EXISTS timescaledb;
--> statement-breakpoint
SELECT create_hypertable('trades', by_range('ts', INTERVAL '7 days'));
--> statement-breakpoint
SELECT create_hypertable('price_points', by_range('ts', INTERVAL '7 days'));
--> statement-breakpoint
SELECT create_hypertable('pool_snapshots', by_range('ts', INTERVAL '7 days'));
--> statement-breakpoint
ALTER TABLE trades SET (timescaledb.compress, timescaledb.compress_segmentby = 'market', timescaledb.compress_orderby = 'ts DESC, tx, log_index');
--> statement-breakpoint
ALTER TABLE price_points SET (timescaledb.compress, timescaledb.compress_segmentby = 'market, outcome', timescaledb.compress_orderby = 'ts DESC, trade_tx, log_index');
--> statement-breakpoint
ALTER TABLE pool_snapshots SET (timescaledb.compress, timescaledb.compress_orderby = 'ts DESC, read_block, trigger');
--> statement-breakpoint
SELECT add_compression_policy('trades', compress_after => INTERVAL '30 days');
--> statement-breakpoint
SELECT add_compression_policy('price_points', compress_after => INTERVAL '30 days');
--> statement-breakpoint
SELECT add_compression_policy('pool_snapshots', compress_after => INTERVAL '30 days');
--> statement-breakpoint
CREATE MATERIALIZED VIEW price_1m WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
SELECT time_bucket(INTERVAL '1 minute', ts) AS bucket, market, outcome,
       first(price_wad, block * 1000000 + log_index) AS open, max(price_wad) AS high, min(price_wad) AS low,
       last(price_wad, block * 1000000 + log_index) AS close, count(*) AS points
FROM price_points
GROUP BY bucket, market, outcome
WITH NO DATA;
--> statement-breakpoint
SELECT add_continuous_aggregate_policy('price_1m', start_offset => NULL, end_offset => INTERVAL '1 minute', schedule_interval => INTERVAL '1 minute');
