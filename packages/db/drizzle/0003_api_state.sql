-- The API's alerts and state get tables of their own, so that the API needs no right to write the indexer's: whoever
-- breaks into the public API could otherwise move the timelock watch's position, resolve its alerts or lock its table.
-- The rights themselves are in grants.sql, which migrate() applies after this.
CREATE TABLE "api_alerts" (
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
CREATE TABLE "api_state" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "api_alerts_open" ON "api_alerts" USING btree ("resolved_at","severity");
--> statement-breakpoint
INSERT INTO api_alerts SELECT key, code, severity, source, msg, detail, first_seen, last_seen, count, resolved_at
  FROM alerts WHERE source = 'api';
--> statement-breakpoint
DELETE FROM alerts WHERE source = 'api';
--> statement-breakpoint
-- relay.reverts is not carried over: reverted relays are counted for each account from its own relays.
INSERT INTO api_state SELECT key, value, updated_at FROM service_state WHERE key IN ('relay.paused', 'usdg.mode');
--> statement-breakpoint
DELETE FROM service_state WHERE key IN ('relay.paused', 'relay.reverts', 'usdg.mode');
