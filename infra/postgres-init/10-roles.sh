#!/bin/sh
# Creates the two service roles (M5a D48), sets their passwords and hands the database to the indexer, which owns and
# migrates it. Safe to run again: the image runs it when it creates the database, deploy.sh on every deploy.
# The passwords stay in the environment: psql reads them there (\getenv) and quotes them itself (:'name'). Put into the
# text by the shell, a quote in one would end the string, and psql and the server's log would print it.
set -eu
: "${INDEXER_DB_PASSWORD:?is not set}" "${API_DB_PASSWORD:?is not set}"
psql -X -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
CREATE EXTENSION IF NOT EXISTS timescaledb;
-- The server logs a statement that fails, and these hold the passwords.
SET log_min_error_statement = panic;
\getenv indexer_password INDEXER_DB_PASSWORD
\getenv api_password API_DB_PASSWORD
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'closari_indexer') THEN CREATE ROLE closari_indexer LOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'closari_api') THEN CREATE ROLE closari_api LOGIN; END IF;
END $$;
ALTER ROLE closari_indexer PASSWORD :'indexer_password';
ALTER ROLE closari_api PASSWORD :'api_password';
-- The API holds 10 connections, and one or two more for a moment (a check, relay:pause). Of the server's 30 the rest stays free for
-- the indexer, a backup and an operator, whatever somebody who breaks into the API does.
ALTER ROLE closari_api CONNECTION LIMIT 14;
ALTER DATABASE :"DBNAME" OWNER TO closari_indexer;
ALTER SCHEMA public OWNER TO closari_indexer;
SQL
