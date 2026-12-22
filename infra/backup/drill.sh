#!/usr/bin/env bash
# The API's database tests on databases that were restored from a backup, on a test server. That a filled database comes back
# the same is tested by `bun run backup:test`. CI runs both on every push.
#
#   TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres TEST_PG_CONTAINER=<its container> infra/backup/drill.sh
#
# It makes and drops databases of its own. The key is made for this run and thrown away.
set -euo pipefail
: "${TEST_DATABASE_URL:?is not set}" "${TEST_PG_CONTAINER:?is not set}"
cd "$(dirname "$0")/../.."
for tool in age age-keygen rsync flock docker; do
  command -v "$tool" >/dev/null || { echo "the drill needs $tool"; exit 1; }
done
export BACKUP_DRILL=true
T=$(mktemp -d)
NAME=
ended() {
  rm -rf "$T"
  [ -z "$NAME" ] || docker exec "$TEST_PG_CONTAINER" psql -Xq -U postgres -c "drop database if exists $NAME with (force)"
}
trap ended EXIT

age-keygen -o "$T/key" 2>/dev/null
NEW=$(bun run infra/backup/drill-source.ts)
# It is dropped at the end: only a test database's name will do.
[[ $NEW =~ ^closari_t_[a-z0-9_]+$ ]] || { echo "not a test database: $NEW"; exit 1; }
NAME=$NEW
mkdir "$T/there"
BACKUP_DIR=$T/here BACKUP_STATE=$T/state BACKUP_TARGET=$T/there BACKUP_AGE_RECIPIENT=$(age-keygen -y "$T/key") \
  BACKUP_CONTAINER=$TEST_PG_CONTAINER BACKUP_DATABASE=$NAME infra/backup/backup.sh weekly
cat >"$T/restore.sh" <<EOF
set -euo pipefail
age -d -i "$T/key" "$T"/there/closari-weekly-*.dump.age | "$PWD/infra/backup/restore.sh" weekly "$TEST_PG_CONTAINER" "\$1"
EOF
TEST_RESTORE=$T/restore.sh bun test apps/api/test/db --timeout 600000
