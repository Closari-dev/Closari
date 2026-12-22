#!/usr/bin/env bash
# Tests backup.sh in a temporary folder: a real rsync between two folders, stand-ins for Docker, age, curl and systemctl. The
# dump itself and the way back are tested on a real database by test/db/restore.test.ts. Needs rsync and flock; changes nothing else.
#
#   infra/backup/test.sh
#
# ok() takes the result of the condition before it.
# shellcheck disable=SC2319
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
passed=0
failed=0
ok() { if [ "$2" = 0 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: $1"; fi; }

mkdir "$T/bin"
stub() { cat >"$T/bin/$1"; chmod +x "$T/bin/$1"; }
stub docker <<'E'
#!/usr/bin/env bash
echo "docker $*" >>"$T/calls"
case $1 in
  inspect) cat "$T/running" 2>/dev/null ;;
  exec) [ ! -e "$T/dump-fails" ] || { echo "PGDMP half a dump"; exit 1; }; echo "PGDMP secret row" ;;
esac
E
stub age <<'E'
#!/usr/bin/env bash
echo "age $*" >>"$T/calls"
[ -e "$T/age-fails" ] && exit 1
echo age-encryption.org/v1
tr 'a-z' 'n-za-m'
E
stub systemctl <<'E'
#!/usr/bin/env bash
cat "$T/setup" 2>/dev/null
[ "$(cat "$T/setup" 2>/dev/null)" = enabled ]
E
stub curl <<'E'
#!/usr/bin/env bash
echo "curl $*" >>"$T/calls"
cat >>"$T/curl-stdin"
E
export T

HOOK=https://hooks.backup.invalid/T0k3nT0k3n
fresh() {
  rm -rf "$T/here" "$T/there" "$T/state" "$T/calls" "$T/curl-stdin" "$T"/*-fails
  mkdir "$T/here" "$T/there"
  echo true >"$T/running"
  echo not-found >"$T/setup"
  touch "$T/calls" "$T/curl-stdin"
}
# backup <kind> [NAME=value ...]
backup() {
  local kind=$1
  shift
  OUT=$(env PATH="$T/bin:$PATH" BACKUP_DIR="$T/here" BACKUP_STATE="$T/state" BACKUP_SSH_DIR="$T/keys" BACKUP_DRILL=true \
    BACKUP_AGE_RECIPIENT=age1test BACKUP_TARGET="$T/there" BACKUP_ALERT_WEBHOOK_URL="$HOOK" "$@" bash "$HERE/backup.sh" "$kind" 2>&1)
  CODE=$?
}
count() { find "$1" -type f -name "$2" | wc -l; }
old() { # <folder> <kind> <days ago>...
  local dir=$1 kind=$2 d
  shift 2
  for d in "$@"; do echo x >"$dir/closari-$kind-$(date -u -d "$d days ago" +%Y%m%dT%H%M%SZ).dump.age"; done
}

# ---- a good run
fresh
backup nightly
ok "a nightly backup ends well" "$CODE"
[ "$(count "$T/here" 'closari-nightly-*.dump.age')" = 1 ] && [ "$(count "$T/there" 'closari-nightly-*.dump.age')" = 1 ]
ok "the file is here and there" $?
cmp -s "$T/here/"*.age "$T/there/"*.age; ok "both are the same" $?
! grep -rq "secret row" "$T/here" "$T/there"; ok "nothing readable is on a disk" $?
[ "$(stat -c %a "$T/here/"*.age)" = 600 ] && [ "$(stat -c %a "$T/there/"*.age)" = 600 ]; ok "both are for the owner only" $?
grep -q -- '-t public.api_keys -t public.api_key_links -t public.trade_intents -t public.relays closari$' "$T/calls"
ok "nightly dumps the API's tables only" $?
grep -qE '^20[0-9-]+T[0-9:]+Z closari-nightly-.*\.dump\.age [0-9]+$' "$T/state/last-success"; ok "the stamp has the time, the name and the size" $?
[ -e "$T/state/last-success-nightly" ] && [ ! -e "$T/state/last-success-weekly" ]; ok "each kind has a stamp of its own" $?
[ ! -s "$T/curl-stdin" ]; ok "a good run posts nothing" $?
backup weekly
[ "$CODE" = 0 ] && grep -qE 'pg_dump -U postgres -Fc closari$' "$T/calls"; ok "weekly dumps everything" $?

# ---- settings
for bad in "BACKUP_AGE_RECIPIENT=" "BACKUP_AGE_RECIPIENT=AGE-SECRET-KEY-1ABC" "BACKUP_TARGET=" "BACKUP_DRILL=no" "BACKUP_TARGET=x@host:" "BACKUP_TARGET=x@host:/" "BACKUP_TARGET=x@host://" "BACKUP_KEEP_DAYS=0" "BACKUP_KEEP_DAYS=x"; do
  fresh
  backup nightly "$bad"
  [ "$CODE" = 1 ] && ! grep -q '^docker exec' "$T/calls"; ok "refused before any dump: $bad" $?
  ! printf '%s' "$OUT" | grep -q "SECRET-KEY"; ok "and its value is not shown" $?
done
fresh
backup hourly
[ "$CODE" = 2 ]; ok "an unknown kind is refused" $?

# ---- what fails leaves no stamp, no half file, and one post without the URL in an argument
for what in dump age; do
  fresh
  touch "$T/$what-fails"
  backup nightly
  [ "$CODE" != 0 ] && [ ! -e "$T/state/last-success" ]; ok "no stamp when it fails: $what" $?
  [ -z "$(ls -A "$T/here")" ] && [ -z "$(ls -A "$T/there")" ]; ok "no half file is left: $what" $?
  grep -q "$HOOK" "$T/curl-stdin" && ! grep -q "T0k3n" "$T/calls"; ok "one post, its URL in no argument: $what" $?
  grep -q '"code":"backupFailed","severity":"warn","msg":"The nightly backup failed while dumping' "$T/calls"; ok "the post says what failed: $what" $?
  grep -q '"text":"WARN: The nightly backup failed while dumping[^"]*","content":"WARN: The nightly backup failed while dumping' "$T/calls"; ok "and a chat can show it: $what" $?
  ! printf '%s' "$OUT" | grep -q "T0k3n"; ok "the output does not show the URL: $what" $?
done
fresh
rmdir "$T/there"
touch "$T/there" # a file where the folder should be
backup nightly
[ "$CODE" != 0 ] && [ ! -e "$T/state/last-success" ]; ok "a copy that does not arrive is a failure" $?
[ "$(count "$T/here" '*.dump.age')" = 1 ]; ok "the file here stays" $?
rm "$T/there"

# ---- the database is stopped
fresh
echo false >"$T/running"
backup nightly
[ "$CODE" = 0 ] && [ ! -e "$T/state/last-success" ]; ok "on the devnet's days there is nothing to back up, and no stamp" $?
echo enabled >"$T/setup"
backup nightly
[ "$CODE" = 1 ] && [ -s "$T/curl-stdin" ]; ok "while mainnet is set up, a stopped database is a failure" $?

for silent in setup running; do
  fresh
  echo false >"$T/running"
  rm "$T/$silent"
  backup nightly
  [ "$CODE" = 1 ] && [ -s "$T/curl-stdin" ]; ok "no answer about it is a failure too, not a day off: $silent" $?
done

# ---- retention
fresh
for side in here there; do
  old "$T/$side" nightly 1 5 13 15 20
  old "$T/$side" weekly 7 21 28
  echo x >"$T/$side/notes.txt"
done
backup nightly
[ "$CODE" = 0 ]; ok "a run with old backups ends well" $?
for side in here there; do
  [ "$(count "$T/$side" 'closari-nightly-*')" = 4 ]; ok "$side: nightly ones older than 14 days are gone, the others stay" $?
  [ "$(count "$T/$side" 'closari-weekly-*')" = 3 ] && [ -e "$T/$side/notes.txt" ]; ok "$side: nothing else is touched" $?
done
backup weekly
for side in here there; do [ "$(count "$T/$side" 'closari-weekly-*')" = 2 ]; ok "$side: weekly ones have their own turn" $?; done

fresh
old "$T/there" nightly 30 40 50
backup nightly
[ "$CODE" = 0 ] && [ "$(count "$T/there" 'closari-nightly-*')" = 2 ]; ok "after a long pause the newest old one stays beside the new one" $?
fresh
old "$T/there" nightly 1 2 3
backup nightly
[ "$(count "$T/there" 'closari-nightly-*')" = 4 ]; ok "an empty folder here empties nothing there" $?

echo "$passed passed, $failed failed"
[ "$failed" = 0 ]
