#!/bin/sh
# Creates the two service roles (M5a D48) and hands the database to the indexer, which owns and migrates it.
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<SQL
CREATE EXTENSION IF NOT EXISTS timescaledb;
CREATE ROLE closari_indexer LOGIN PASSWORD '${INDEXER_DB_PASSWORD}';
CREATE ROLE closari_api LOGIN PASSWORD '${API_DB_PASSWORD}';
ALTER DATABASE ${POSTGRES_DB} OWNER TO closari_indexer;
ALTER SCHEMA public OWNER TO closari_indexer;
SQL
