CREATE TABLE "alerts" (
	"key" text PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"severity" text NOT NULL,
	"source" text NOT NULL,
	"msg" text NOT NULL,
	"detail" jsonb NOT NULL,
	"first_seen" timestamp with time zone NOT NULL,
	"last_seen" timestamp with time zone NOT NULL,
	"count" integer NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "api_key_links" (
	"key_hash" "bytea" PRIMARY KEY NOT NULL,
	"account" "bytea" NOT NULL,
	"signature" "bytea" NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "api_keys" (
	"key_hash" "bytea" PRIMARY KEY NOT NULL,
	"key_prefix" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_day" date
);
--> statement-breakpoint
CREATE TABLE "assets" (
	"token" "bytea" PRIMARY KEY NOT NULL,
	"ticker" text NOT NULL,
	"ticker_source" text NOT NULL,
	"pyth_id" "bytea" NOT NULL,
	"cl_feed" "bytea" NOT NULL,
	"tick_price8" bigint NOT NULL,
	"budget_above" numeric(78, 0) NOT NULL,
	"budget_range" numeric(78, 0) NOT NULL,
	"budget_up_down" numeric(78, 0) NOT NULL,
	"vol_bps" integer NOT NULL,
	"listed" boolean NOT NULL,
	"asset_block" bigint NOT NULL,
	CONSTRAINT "assets_ticker_unique" UNIQUE("ticker")
);
--> statement-breakpoint
CREATE TABLE "block_hashes" (
	"number" bigint PRIMARY KEY NOT NULL,
	"hash" "bytea" NOT NULL,
	"ts" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "builder_accruals" (
	"builder" "bytea" NOT NULL,
	"market" "bytea" NOT NULL,
	"fees" numeric(78, 0) NOT NULL,
	"amount" numeric(78, 0) NOT NULL,
	"claimed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "builder_accruals_builder_market_pk" PRIMARY KEY("builder","market")
);
--> statement-breakpoint
CREATE TABLE "calendar_days" (
	"day_id" integer PRIMARY KEY NOT NULL,
	"open_ts" timestamp with time zone,
	"close_ts" timestamp with time zone,
	"early_close" boolean DEFAULT false NOT NULL,
	"onchain" boolean DEFAULT false NOT NULL,
	"skipped" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"listed" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "claim_events" (
	"block" bigint NOT NULL,
	"block_hash" "bytea" NOT NULL,
	"tx" "bytea" NOT NULL,
	"log_index" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"market" "bytea" NOT NULL,
	"account" "bytea" NOT NULL,
	"kind" text NOT NULL,
	"amount" numeric(78, 0) NOT NULL,
	CONSTRAINT "claim_events_tx_log" UNIQUE("tx","log_index")
);
--> statement-breakpoint
CREATE TABLE "claims" (
	"market" "bytea" NOT NULL,
	"account" "bytea" NOT NULL,
	"amount" numeric(78, 0) NOT NULL,
	"status" text NOT NULL,
	"tx" "bytea" NOT NULL,
	"block" bigint NOT NULL,
	CONSTRAINT "claims_market_account_pk" PRIMARY KEY("market","account")
);
--> statement-breakpoint
CREATE TABLE "config_events" (
	"block" bigint NOT NULL,
	"block_hash" "bytea" NOT NULL,
	"tx" "bytea" NOT NULL,
	"log_index" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"contract" "bytea" NOT NULL,
	"kind" text NOT NULL,
	"args" jsonb NOT NULL,
	CONSTRAINT "config_events_tx_log" UNIQUE("tx","log_index")
);
--> statement-breakpoint
CREATE TABLE "cross_checks" (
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
	"fresh" boolean NOT NULL,
	"diff_bps" numeric(78, 0) NOT NULL,
	CONSTRAINT "cross_checks_tx_log" UNIQUE("tx","log_index")
);
--> statement-breakpoint
CREATE TABLE "fee_distributions" (
	"market" "bytea" PRIMARY KEY NOT NULL,
	"block" bigint NOT NULL,
	"block_hash" "bytea" NOT NULL,
	"tx" "bytea" NOT NULL,
	"log_index" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"total" numeric(78, 0) NOT NULL,
	"to_pool" numeric(78, 0) NOT NULL,
	"to_treasury" numeric(78, 0) NOT NULL,
	"to_bounty" numeric(78, 0) NOT NULL,
	"to_builders" numeric(78, 0) NOT NULL,
	"builderless_to_pool" numeric(78, 0) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "indexer_cursor" (
	"stream" text PRIMARY KEY NOT NULL,
	"block" bigint NOT NULL,
	"hash" "bytea" NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "indexer_meta" (
	"id" smallint PRIMARY KEY NOT NULL,
	"chain_id" integer NOT NULL,
	"factory" "bytea" NOT NULL,
	"start_block" bigint NOT NULL,
	"schema_version" integer NOT NULL,
	"contracts" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "indexer_meta_single_row" CHECK (id = 1)
);
--> statement-breakpoint
CREATE TABLE "listings" (
	"block" bigint NOT NULL,
	"block_hash" "bytea" NOT NULL,
	"tx" "bytea" NOT NULL,
	"log_index" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"token" "bytea" NOT NULL,
	"day_id" integer NOT NULL,
	"ref_price8" bigint NOT NULL,
	"multiplier" numeric(78, 0) NOT NULL,
	"pyth_id" "bytea",
	"cl_feed" "bytea",
	"created_ts" timestamp with time zone,
	"open_ts" timestamp with time zone,
	"close_ts" timestamp with time zone,
	"reads_unavailable" boolean DEFAULT false NOT NULL,
	"markets" jsonb NOT NULL,
	"skipped" jsonb NOT NULL,
	CONSTRAINT "listings_token_day_id_pk" PRIMARY KEY("token","day_id"),
	CONSTRAINT "listings_tx_log" UNIQUE("tx","log_index")
);
--> statement-breakpoint
CREATE TABLE "market_events" (
	"block" bigint NOT NULL,
	"block_hash" "bytea" NOT NULL,
	"tx" "bytea" NOT NULL,
	"log_index" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"market" "bytea" NOT NULL,
	"kind" text NOT NULL,
	"args" jsonb NOT NULL,
	CONSTRAINT "market_events_tx_log" UNIQUE("tx","log_index")
);
--> statement-breakpoint
CREATE TABLE "market_skips" (
	"block" bigint NOT NULL,
	"block_hash" "bytea" NOT NULL,
	"tx" "bytea" NOT NULL,
	"log_index" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"token" "bytea" NOT NULL,
	"day_id" integer NOT NULL,
	"slot" smallint NOT NULL,
	"reason" smallint NOT NULL,
	"label" text NOT NULL,
	CONSTRAINT "market_skips_tx_log" UNIQUE("tx","log_index")
);
--> statement-breakpoint
CREATE TABLE "markets" (
	"address" "bytea" PRIMARY KEY NOT NULL,
	"block" bigint NOT NULL,
	"block_hash" "bytea" NOT NULL,
	"tx" "bytea" NOT NULL,
	"log_index" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"token" "bytea" NOT NULL,
	"day_id" integer NOT NULL,
	"slot" smallint NOT NULL,
	"kind" smallint NOT NULL,
	"n" smallint NOT NULL,
	"edges_price8" jsonb NOT NULL,
	"b_wad" numeric(78, 0) NOT NULL,
	"budget" numeric(78, 0) NOT NULL,
	"multiplier" numeric(78, 0) NOT NULL,
	"prior_wad" jsonb NOT NULL,
	"base_fee_bps" integer NOT NULL,
	"ramp_max_bps" integer NOT NULL,
	"created_ts" timestamp with time zone NOT NULL,
	"open_ts" timestamp with time zone NOT NULL,
	"halt_ts" timestamp with time zone NOT NULL,
	"close_ts" timestamp with time zone NOT NULL,
	"state" smallint DEFAULT 0 NOT NULL,
	"winner" smallint,
	"void_reason" smallint,
	"void_prices_wad" jsonb,
	"settle_price8" bigint,
	"final_block" bigint,
	"swept" boolean DEFAULT false NOT NULL,
	"swept_to_pool" numeric(78, 0),
	"fees_pulled" numeric(78, 0),
	CONSTRAINT "markets_tx_log_slot" UNIQUE("tx","log_index","slot")
);
--> statement-breakpoint
CREATE TABLE "pnl" (
	"market" "bytea" NOT NULL,
	"account" "bytea" NOT NULL,
	"paid" numeric(78, 0) NOT NULL,
	"received" numeric(78, 0) NOT NULL,
	"claimed" numeric(78, 0) NOT NULL,
	"claim_status" text,
	"result_at_final" numeric(78, 0),
	CONSTRAINT "pnl_market_account_pk" PRIMARY KEY("market","account")
);
--> statement-breakpoint
CREATE TABLE "pool_events" (
	"block" bigint NOT NULL,
	"block_hash" "bytea" NOT NULL,
	"tx" "bytea" NOT NULL,
	"log_index" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"account" "bytea",
	"receiver" "bytea",
	"market" "bytea",
	"assets" numeric(78, 0),
	"shares" numeric(78, 0),
	"exit_fee" numeric(78, 0),
	"budget" numeric(78, 0),
	"request_id" numeric(78, 0),
	"requested_at" timestamp with time zone,
	"reads_unavailable" boolean DEFAULT false NOT NULL,
	CONSTRAINT "pool_events_tx_log" UNIQUE("tx","log_index")
);
--> statement-breakpoint
CREATE TABLE "pool_snapshots" (
	"ts" timestamp with time zone NOT NULL,
	"read_block" bigint NOT NULL,
	"trigger" text NOT NULL,
	"free_cash" numeric(78, 0),
	"reserved" numeric(78, 0),
	"nav_instant" numeric(78, 0),
	"nav_deposit" numeric(78, 0),
	"total_supply" numeric(78, 0),
	"queued_shares" numeric(78, 0),
	"owed_total" numeric(78, 0),
	"sum_worst" numeric(78, 0),
	"sum_best" numeric(78, 0),
	"traded_live" numeric(78, 0),
	"missing" boolean NOT NULL,
	CONSTRAINT "pool_snapshots_ts_read_block_trigger_pk" PRIMARY KEY("ts","read_block","trigger")
);
--> statement-breakpoint
CREATE TABLE "positions" (
	"market" "bytea" NOT NULL,
	"owner" "bytea" NOT NULL,
	"outcome" smallint NOT NULL,
	"shares" numeric(78, 0) NOT NULL,
	"fees_paid" numeric(78, 0) NOT NULL,
	"net_paid" numeric(78, 0) NOT NULL,
	"last_block" bigint NOT NULL,
	"checked_block" bigint,
	CONSTRAINT "positions_market_owner_outcome_pk" PRIMARY KEY("market","owner","outcome")
);
--> statement-breakpoint
CREATE TABLE "price_points" (
	"ts" timestamp with time zone NOT NULL,
	"market" "bytea" NOT NULL,
	"outcome" smallint NOT NULL,
	"price_wad" numeric(78, 0) NOT NULL,
	"trade_tx" "bytea" NOT NULL,
	"log_index" integer NOT NULL,
	"block" bigint NOT NULL,
	CONSTRAINT "price_points_ts_trade_tx_log_index_outcome_pk" PRIMARY KEY("ts","trade_tx","log_index","outcome")
);
--> statement-breakpoint
CREATE TABLE "proof_bundles" (
	"token" "bytea" NOT NULL,
	"day_id" integer NOT NULL,
	"block" bigint NOT NULL,
	"bundle" jsonb NOT NULL,
	"level" smallint NOT NULL,
	"verify_ok" boolean NOT NULL,
	"recompute_ok" boolean NOT NULL,
	"unavailable" boolean NOT NULL,
	"built_block" bigint NOT NULL,
	"built_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "proof_bundles_token_day_id_pk" PRIMARY KEY("token","day_id")
);
--> statement-breakpoint
CREATE TABLE "pyth_updates" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"pyth_id" "bytea" NOT NULL,
	"publish_time" timestamp with time zone NOT NULL,
	"prev_publish_time" timestamp with time zone,
	"price" bigint NOT NULL,
	"conf" numeric(78, 0) NOT NULL,
	"expo" integer NOT NULL,
	"raw" "bytea" NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source" text NOT NULL,
	"tx" "bytea" NOT NULL,
	"block" bigint NOT NULL,
	CONSTRAINT "pyth_updates_tx_feed_time" UNIQUE("tx","pyth_id","publish_time")
);
--> statement-breakpoint
CREATE TABLE "relays" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"intent_id" "bytea" NOT NULL,
	"account" "bytea" NOT NULL,
	"market" "bytea" NOT NULL,
	"mode" text NOT NULL,
	"utc_day" date NOT NULL,
	"tx" "bytea",
	"status" text NOT NULL,
	"gas_used" bigint,
	"fee_wei" numeric(78, 0),
	"error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "relays_intent_id_unique" UNIQUE("intent_id")
);
--> statement-breakpoint
CREATE TABLE "router_events" (
	"block" bigint NOT NULL,
	"block_hash" "bytea" NOT NULL,
	"tx" "bytea" NOT NULL,
	"log_index" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"account" "bytea",
	"amount" numeric(78, 0),
	"requested" numeric(78, 0),
	"args" jsonb NOT NULL,
	CONSTRAINT "router_events_tx_log" UNIQUE("tx","log_index")
);
--> statement-breakpoint
CREATE TABLE "service_state" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "settlement_actions" (
	"block" bigint NOT NULL,
	"block_hash" "bytea" NOT NULL,
	"tx" "bytea" NOT NULL,
	"log_index" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"action" text NOT NULL,
	"token" "bytea",
	"day_id" integer,
	"market" "bytea",
	"sender" "bytea" NOT NULL,
	"gas_used" bigint NOT NULL,
	CONSTRAINT "settlement_actions_tx_log" UNIQUE("tx","log_index")
);
--> statement-breakpoint
CREATE TABLE "settlement_finals" (
	"block" bigint NOT NULL,
	"block_hash" "bytea" NOT NULL,
	"tx" "bytea" NOT NULL,
	"log_index" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"token" "bytea" NOT NULL,
	"day_id" integer NOT NULL,
	"kind" smallint NOT NULL,
	"price8" bigint NOT NULL,
	"day_void" smallint NOT NULL,
	CONSTRAINT "settlement_finals_tx_log" UNIQUE("tx","log_index")
);
--> statement-breakpoint
CREATE TABLE "settlement_submissions" (
	"block" bigint NOT NULL,
	"block_hash" "bytea" NOT NULL,
	"tx" "bytea" NOT NULL,
	"log_index" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"token" "bytea" NOT NULL,
	"day_id" integer NOT NULL,
	"kind" smallint NOT NULL,
	"tier" smallint NOT NULL,
	"price8" bigint NOT NULL,
	"conf8" numeric(78, 0) NOT NULL,
	"publish_time" timestamp with time zone,
	"sender" "bytea" NOT NULL,
	"update_source" text,
	"update_data" jsonb,
	"decoded" jsonb,
	"update_fee_wei" numeric(78, 0),
	CONSTRAINT "settlement_submissions_tx_log" UNIQUE("tx","log_index")
);
--> statement-breakpoint
CREATE TABLE "settlements" (
	"token" "bytea" NOT NULL,
	"day_id" integer NOT NULL,
	"kind" smallint NOT NULL,
	"tier" smallint NOT NULL,
	"price8" bigint,
	"conf8" numeric(78, 0),
	"publish_time" timestamp with time zone,
	"first_submit_ts" timestamp with time zone,
	"cl_round_id" numeric(78, 0),
	"cl_answer8" numeric(78, 0),
	"cl_updated_at" timestamp with time zone,
	"cl_fresh" boolean,
	"diff_bps" numeric(78, 0),
	"day_void" smallint DEFAULT 0 NOT NULL,
	"final" boolean NOT NULL,
	"final_kind" text,
	"final_tx" "bytea",
	"final_block" bigint,
	"tx" "bytea",
	CONSTRAINT "settlements_token_day_id_kind_pk" PRIMARY KEY("token","day_id","kind")
);
--> statement-breakpoint
CREATE TABLE "staking_events" (
	"block" bigint NOT NULL,
	"block_hash" "bytea" NOT NULL,
	"tx" "bytea" NOT NULL,
	"log_index" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"account" "bytea",
	"amount" numeric(78, 0),
	"args" jsonb NOT NULL,
	CONSTRAINT "staking_events_tx_log" UNIQUE("tx","log_index")
);
--> statement-breakpoint
CREATE TABLE "trade_intents" (
	"intent_id" "bytea" PRIMARY KEY NOT NULL,
	"owner" "bytea" NOT NULL,
	"market" "bytea" NOT NULL,
	"mode" text NOT NULL,
	"intent" jsonb NOT NULL,
	"typed_data" jsonb,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "trades" (
	"block" bigint NOT NULL,
	"block_hash" "bytea" NOT NULL,
	"tx" "bytea" NOT NULL,
	"log_index" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"market" "bytea" NOT NULL,
	"owner" "bytea" NOT NULL,
	"outcome" smallint NOT NULL,
	"is_buy" boolean NOT NULL,
	"shares" numeric(78, 0) NOT NULL,
	"gross" numeric(78, 0) NOT NULL,
	"fee" numeric(78, 0) NOT NULL,
	"builder" "bytea",
	"prices_wad" jsonb NOT NULL,
	CONSTRAINT "trades_ts_tx_log_index_pk" PRIMARY KEY("ts","tx","log_index")
);
--> statement-breakpoint
CREATE TABLE "withdraw_requests" (
	"id" numeric(78, 0) PRIMARY KEY NOT NULL,
	"owner" "bytea" NOT NULL,
	"receiver" "bytea",
	"shares" numeric(78, 0) NOT NULL,
	"requested_at" timestamp with time zone,
	"processed_assets" numeric(78, 0),
	"processed_block" bigint,
	"deferred" boolean DEFAULT false NOT NULL,
	"reads_unavailable" boolean DEFAULT false NOT NULL,
	"block" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX "alerts_open" ON "alerts" USING btree ("resolved_at","severity");--> statement-breakpoint
CREATE INDEX "api_key_links_account" ON "api_key_links" USING btree ("account");--> statement-breakpoint
CREATE INDEX "claim_events_block" ON "claim_events" USING btree ("block");--> statement-breakpoint
CREATE INDEX "claim_events_ma" ON "claim_events" USING btree ("market","account");--> statement-breakpoint
CREATE INDEX "claims_account" ON "claims" USING btree ("account");--> statement-breakpoint
CREATE INDEX "config_events_block" ON "config_events" USING btree ("block");--> statement-breakpoint
CREATE INDEX "config_events_kind" ON "config_events" USING btree ("kind","block");--> statement-breakpoint
CREATE INDEX "cross_checks_block" ON "cross_checks" USING btree ("block");--> statement-breakpoint
CREATE INDEX "cross_checks_day" ON "cross_checks" USING btree ("token","day_id");--> statement-breakpoint
CREATE INDEX "fee_distributions_block" ON "fee_distributions" USING btree ("block");--> statement-breakpoint
CREATE INDEX "listings_block" ON "listings" USING btree ("block");--> statement-breakpoint
CREATE INDEX "market_events_block" ON "market_events" USING btree ("block");--> statement-breakpoint
CREATE INDEX "market_events_market" ON "market_events" USING btree ("market");--> statement-breakpoint
CREATE INDEX "market_skips_block" ON "market_skips" USING btree ("block");--> statement-breakpoint
CREATE INDEX "market_skips_day" ON "market_skips" USING btree ("token","day_id");--> statement-breakpoint
CREATE INDEX "markets_block" ON "markets" USING btree ("block");--> statement-breakpoint
CREATE INDEX "markets_day_state" ON "markets" USING btree ("day_id","state");--> statement-breakpoint
CREATE INDEX "markets_token_day" ON "markets" USING btree ("token","day_id");--> statement-breakpoint
CREATE INDEX "pnl_account" ON "pnl" USING btree ("account");--> statement-breakpoint
CREATE INDEX "pool_events_block" ON "pool_events" USING btree ("block");--> statement-breakpoint
CREATE INDEX "pool_events_kind" ON "pool_events" USING btree ("kind","block");--> statement-breakpoint
CREATE INDEX "pool_events_request" ON "pool_events" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "pool_snapshots_read_block" ON "pool_snapshots" USING btree ("read_block");--> statement-breakpoint
CREATE INDEX "positions_owner" ON "positions" USING btree ("owner");--> statement-breakpoint
CREATE INDEX "price_points_market" ON "price_points" USING btree ("market","outcome","ts");--> statement-breakpoint
CREATE INDEX "price_points_block" ON "price_points" USING btree ("block");--> statement-breakpoint
CREATE INDEX "proof_bundles_block" ON "proof_bundles" USING btree ("block");--> statement-breakpoint
CREATE INDEX "pyth_updates_block" ON "pyth_updates" USING btree ("block");--> statement-breakpoint
CREATE INDEX "pyth_updates_feed_time" ON "pyth_updates" USING btree ("pyth_id","publish_time");--> statement-breakpoint
CREATE INDEX "relays_account_day" ON "relays" USING btree ("account","utc_day");--> statement-breakpoint
CREATE INDEX "relays_day" ON "relays" USING btree ("utc_day");--> statement-breakpoint
CREATE INDEX "router_events_block" ON "router_events" USING btree ("block");--> statement-breakpoint
CREATE INDEX "router_events_kind" ON "router_events" USING btree ("kind","account");--> statement-breakpoint
CREATE INDEX "settlement_actions_block" ON "settlement_actions" USING btree ("block");--> statement-breakpoint
CREATE INDEX "settlement_actions_day" ON "settlement_actions" USING btree ("token","day_id");--> statement-breakpoint
CREATE INDEX "settlement_finals_block" ON "settlement_finals" USING btree ("block");--> statement-breakpoint
CREATE INDEX "settlement_finals_day" ON "settlement_finals" USING btree ("token","day_id");--> statement-breakpoint
CREATE INDEX "settlement_submissions_block" ON "settlement_submissions" USING btree ("block");--> statement-breakpoint
CREATE INDEX "settlement_submissions_day" ON "settlement_submissions" USING btree ("token","day_id","kind");--> statement-breakpoint
CREATE INDEX "settlements_day" ON "settlements" USING btree ("day_id");--> statement-breakpoint
CREATE INDEX "staking_events_block" ON "staking_events" USING btree ("block");--> statement-breakpoint
CREATE INDEX "trade_intents_expiry" ON "trade_intents" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "trades_market_ts" ON "trades" USING btree ("market","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "trades_owner_ts" ON "trades" USING btree ("owner","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "trades_market_owner" ON "trades" USING btree ("market","owner");--> statement-breakpoint
CREATE INDEX "trades_builder_market" ON "trades" USING btree ("builder","market");--> statement-breakpoint
CREATE INDEX "trades_block" ON "trades" USING btree ("block");