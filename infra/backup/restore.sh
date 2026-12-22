#!/usr/bin/env bash
# Puts a decrypted backup into a database. The dump comes on stdin, so the private key stays where it is and the plain dump is
# never on a disk. From the computer that has the key:
#
#   age -d -i <key file> closari-weekly-<time>.dump.age |
#     ssh <host> sudo /opt/closari-mainnet/repo/infra/backup/restore.sh weekly closari-mainnet-postgres closari
#
#   weekly    the whole database, into one without tables (created when it does not exist)
#   nightly   the API's tables, into a database that the migrations have just made: these tables must be empty
#
# The roles closari_indexer and closari_api must exist (infra/postgres-init/10-roles.sh; prepare-mainnet.sh makes them).
set -euo pipefail
KIND=${1:-}
CONTAINER=${2:-}
DATABASE=${3:-}
if [ $# != 3 ] || [[ ! $KIND =~ ^(weekly|nightly)$ ]] || [[ ! $DATABASE =~ ^[a-z][a-z0-9_]*$ ]]; then
  echo "usage: restore.sh weekly|nightly <container> <database>, with the decrypted dump on stdin" >&2
  exit 2
fi
stop() {
  echo "STOP: $*" >&2
  exit 1
}
sql() { docker exec -e PGOPTIONS='-c client_min_messages=warning' "$CONTAINER" psql -XAtq -v ON_ERROR_STOP=1 -U postgres -d "$1" -c "$2" </dev/null; }

[ "$(sql postgres "select count(*) from pg_roles where rolname in ('closari_indexer', 'closari_api')")" = 2 ] ||
  stop "the roles closari_indexer and closari_api do not exist"
if [ "$KIND" = weekly ]; then
  if [ "$(sql postgres "select count(*) from pg_database where datname = '$DATABASE'")" = 0 ]; then
    sql postgres "create database $DATABASE"
  fi
  [ "$(sql "$DATABASE" "select count(*) from pg_tables where schemaname = 'public'")" = 0 ] || stop "$DATABASE has tables already"
  sql "$DATABASE" "create extension if not exists timescaledb"
  # Timescale's background workers and triggers must rest while its own tables are filled.
  sql "$DATABASE" "select timescaledb_pre_restore()" >/dev/null
  restored=0
  docker exec -i "$CONTAINER" pg_restore -U postgres -d "$DATABASE" --exit-on-error || restored=$?
  sql "$DATABASE" "select timescaledb_post_restore()" >/dev/null
  [ "$restored" = 0 ] || stop "pg_restore failed; drop $DATABASE and start again"
  sql postgres "alter database $DATABASE owner to closari_indexer"
  sql "$DATABASE" "alter schema public owner to closari_indexer"
else
  for t in api_keys api_key_links trade_intents relays; do
    [ "$(sql "$DATABASE" "select count(*) from $t")" = 0 ] || stop "$t in $DATABASE is not empty"
  done
  docker exec -i "$CONTAINER" pg_restore -U postgres -d "$DATABASE" --data-only --single-transaction --exit-on-error ||
    stop "pg_restore failed; nothing was changed"
fi
echo "restored the $KIND backup into $DATABASE"
