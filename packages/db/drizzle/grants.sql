-- Role grants (spec D48). Not journaled: migrate() applies this file after the migrations on every run, so it is
-- idempotent and covers tables added later. Roles are created by ops; a missing role is skipped (migrate() warns).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'closari_api') THEN
    GRANT USAGE ON SCHEMA public TO closari_api;
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO closari_api;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO closari_api;
    GRANT INSERT, UPDATE, DELETE ON api_keys, api_key_links, trade_intents, relays TO closari_api;
    -- API-side alerts (D27), the USDG probe (D36) and the relay pause (D38) have tables of their own.
    GRANT INSERT, UPDATE ON api_alerts, api_state TO closari_api;
    -- Up to version 3 the API wrote the indexer's too. Whoever may write a table may also lock it: no right is left.
    REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON alerts, service_state FROM closari_api;
    GRANT USAGE, SELECT ON SEQUENCE relays_id_seq TO closari_api;
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'closari_indexer') THEN
    GRANT USAGE, CREATE ON SCHEMA public TO closari_indexer;
    GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public TO closari_indexer;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON TABLES TO closari_indexer;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO closari_indexer;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO closari_indexer;
    -- The API owns these tables; the indexer only reads them.
    REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON api_keys, api_key_links, trade_intents, relays FROM closari_indexer;
    REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON api_alerts, api_state FROM closari_indexer;
    -- UPDATE too: when the indexer owns the sequence (production), it holds UPDATE, and nextval() accepts either.
    REVOKE USAGE, UPDATE ON SEQUENCE relays_id_seq FROM closari_indexer;
  END IF;
END $$;
