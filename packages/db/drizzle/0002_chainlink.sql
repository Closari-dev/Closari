-- M8s (Chainlink settlement spec C28): the Pyth-era chain rows cannot be carried over (dropped tables, new NOT NULL
-- columns, a new deployment). Every chain-derived table and the indexer's cursor, meta, alerts and state are emptied,
-- as `indexer --reset` does (apps/indexer/src/meta.ts resetChainTables), so the indexer resyncs from START_BLOCK.
TRUNCATE config_events, listings, market_skips, markets, market_events, trades, price_points, claim_events,
  settlement_submissions, cross_checks, settlement_finals, settlement_actions, pyth_updates, proof_bundles,
  pool_events, fee_distributions, router_events, staking_events, assets, calendar_days, positions, pnl, claims,
  settlements, withdraw_requests, builder_accruals, pool_snapshots, block_hashes, indexer_cursor, indexer_meta;
--> statement-breakpoint
DELETE FROM alerts WHERE source IN ('indexer', 'monitor');
--> statement-breakpoint
DELETE FROM service_state WHERE key LIKE 'indexer.%';
--> statement-breakpoint
DROP TABLE "cross_checks" CASCADE;--> statement-breakpoint
DROP TABLE "pyth_updates" CASCADE;--> statement-breakpoint
DROP TABLE "settlement_submissions" CASCADE;--> statement-breakpoint
ALTER TABLE "assets" DROP COLUMN "pyth_id";--> statement-breakpoint
ALTER TABLE "assets" DROP COLUMN "budget_up_down";--> statement-breakpoint
ALTER TABLE "listings" DROP COLUMN "pyth_id";--> statement-breakpoint
ALTER TABLE "proof_bundles" DROP COLUMN "unavailable";--> statement-breakpoint
ALTER TABLE "settlements" DROP COLUMN "tier";--> statement-breakpoint
ALTER TABLE "settlements" DROP COLUMN "conf8";--> statement-breakpoint
ALTER TABLE "settlements" DROP COLUMN "publish_time";--> statement-breakpoint
ALTER TABLE "settlements" DROP COLUMN "first_submit_ts";--> statement-breakpoint
ALTER TABLE "settlements" DROP COLUMN "cl_round_id";--> statement-breakpoint
ALTER TABLE "settlements" DROP COLUMN "cl_answer8";--> statement-breakpoint
ALTER TABLE "settlements" DROP COLUMN "cl_updated_at";--> statement-breakpoint
ALTER TABLE "settlements" DROP COLUMN "cl_fresh";--> statement-breakpoint
ALTER TABLE "settlements" DROP COLUMN "diff_bps";--> statement-breakpoint
ALTER TABLE "settlements" DROP COLUMN "tx";
--> statement-breakpoint
CREATE TABLE "close_rounds" (
	"token" "bytea" NOT NULL,
	"day_id" integer NOT NULL,
	"role" text NOT NULL,
	"round_id" numeric(78, 0) NOT NULL,
	"answer" numeric(78, 0) NOT NULL,
	"started_at" timestamp with time zone,
	"updated_at" timestamp with time zone,
	"block" bigint NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "close_rounds_token_day_id_role_pk" PRIMARY KEY("token","day_id","role"),
	CONSTRAINT "close_rounds_role" CHECK (role in ('close', 'next', 'latest', 'phaseFirst'))
);
--> statement-breakpoint
CREATE TABLE "close_settlements" (
	"block" bigint NOT NULL,
	"block_hash" "bytea" NOT NULL,
	"tx" "bytea" NOT NULL,
	"log_index" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"token" "bytea" NOT NULL,
	"day_id" integer NOT NULL,
	"round_id" numeric(78, 0) NOT NULL,
	"answer" numeric(78, 0) NOT NULL,
	"updated_at" timestamp with time zone,
	"latest_round_id" numeric(78, 0) NOT NULL,
	"day_void" smallint NOT NULL,
	"sender" "bytea" NOT NULL,
	CONSTRAINT "close_settlements_tx_log" UNIQUE("tx","log_index")
);
--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN "tie_band_bps" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "tie_band_bps" integer;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "ref_round_id" numeric(78, 0) NOT NULL;--> statement-breakpoint
ALTER TABLE "proof_bundles" ADD COLUMN "rpc" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "settlements" ADD COLUMN "round_id" numeric(78, 0);--> statement-breakpoint
ALTER TABLE "settlements" ADD COLUMN "answer" numeric(78, 0);--> statement-breakpoint
ALTER TABLE "settlements" ADD COLUMN "updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "settlements" ADD COLUMN "latest_round_id" numeric(78, 0);--> statement-breakpoint
ALTER TABLE "settlements" ADD COLUMN "settler" "bytea";--> statement-breakpoint
CREATE INDEX "close_rounds_block" ON "close_rounds" USING btree ("block");--> statement-breakpoint
CREATE INDEX "close_settlements_block" ON "close_settlements" USING btree ("block");--> statement-breakpoint
CREATE INDEX "close_settlements_day" ON "close_settlements" USING btree ("token","day_id");
