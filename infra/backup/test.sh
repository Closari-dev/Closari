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

# ---- pull: the copies stay here, and another computer fetches them. This ssh does what sshd does with a key that is tied to serve.sh.
stub ssh <<'E'
#!/usr/bin/env bash
echo "ssh $*" >>"$T/calls"
[ ! -e "$T/ssh-fails" ] || exit 255
export SSH_ORIGINAL_COMMAND=${!#} CLOSARI_BACKUPS=$T/here CLOSARI_FETCH_STATE=$T/fetched
if [ -e "$T/cuts" ] && [[ $SSH_ORIGINAL_COMMAND == get* ]]; then bash "$HERE/serve.sh" | head -c 10; exit 0; fi
if [ -e "$T/lies" ] && [ "$SSH_ORIGINAL_COMMAND" = list ]; then cat "$T/lies"; exit 0; fi
exec bash "$HERE/serve.sh"
E
export HERE
pull() { backup "$1" BACKUP_TARGET=pull BACKUP_FETCH_STATE="$T/fetched"; }
fetch() {
  OUT=$(CLOSARI_SSH="$T/bin/ssh" sh "$HERE/fetch.sh" closari-fetch@host "$T/mine" "$T/key" 2>&1)
  CODE=$?
}
serve() { OUT=$(SSH_ORIGINAL_COMMAND=$1 CLOSARI_BACKUPS="$T/here" CLOSARI_FETCH_STATE="$T/fetched" bash "$HERE/serve.sh" 2>&1); CODE=$?; }
fresh_pull() {
  fresh
  rm -rf "$T/mine" "$T/fetched" "$T/cuts" "$T/lies"
  mkdir "$T/fetched"
}
fresh_pull
pull nightly
pull weekly
ok "with pull a backup ends well" "$CODE"
[ "$(count "$T/here" '*.dump.age')" = 2 ] && [ -z "$(ls -A "$T/there")" ] && [ -s "$T/state/last-success-weekly" ]
ok "both files stay here, and the stamps are written" $?
has_text() { printf '%s' "$OUT" | grep -q "$1"; }
has_text "on this host only until it is fetched (last fetch: never)"; ok "and it says that nobody has fetched" $?
[ "$(stat -c %a "$T/here/"*nightly*.age)" = 640 ]; ok "the group can read them, others cannot" $?
fetch
[ "$CODE" = 0 ] && [ "$(count "$T/mine" '*.dump.age')" = 2 ]; ok "the other computer fetches both" $?
for f in "$T/here/"*.dump.age; do cmp -s "$f" "$T/mine/${f##*/}"; ok "the same bytes: ${f##*/}" $?; done
grep -qE '^20[0-9-]+T[0-9:]+Z closari-(nightly|weekly)-' "$T/fetched/last-fetch"; ok "the host knows when" $?
: >"$T/calls"
fetch
[ "$CODE" = 0 ] && ! grep -q ' get ' "$T/calls" && has_text "^0 new"; ok "a second run fetches nothing again" $?
[ "$(count "$T/here" '*.dump.age')" = 2 ]; ok "nothing is deleted at the source" $?
pull nightly
has_text "last fetch: 20"; ok "the next backup names the last fetch" $?

# what does not arrive whole, or is something else
fresh_pull
pull nightly
touch "$T/cuts"
fetch
[ "$CODE" = 1 ] && [ -z "$(ls -A "$T/mine")" ] && [ ! -e "$T/fetched/last-fetch" ]; ok "a file that is cut off is not kept, and the host is not told" $?
rm "$T/cuts"
echo changed >>"$(ls "$T/here/"*.dump.age)"
fetch
[ "$CODE" = 1 ] && [ -z "$(ls -A "$T/mine")" ]; ok "nor is one that has changed on the host's disk" $?
fresh_pull
pull nightly
fetch
echo changed >>"$(ls "$T/mine/"*.dump.age)"
fetch
[ "$CODE" = 1 ] && has_text DIFFERENT; ok "a copy that has changed here is named, and not overwritten" $?
for lie in "5 $(printf 'a%.0s' $(seq 64)) ../../evil" "5 short closari-nightly-20260101T000000Z.dump.age" 'x; rm -rf ~'; do
  fresh_pull
  printf '%s\n' "$lie" >"$T/lies"
  fetch
  [ "$CODE" = 1 ] && [ -z "$(ls -A "$T/mine")" ] && [ ! -e "$T/evil" ]; ok "a host that lists something else gets nowhere: ${lie:0:20}" $?
done
fresh_pull
fetch
[ "$CODE" = 1 ]; ok "no backups at all is a failure" $?
touch "$T/ssh-fails"
fetch
[ "$CODE" = 1 ]; ok "a host that does not answer is one too" $?

# the key can do three things
fresh_pull
pull nightly
echo secret >"$T/here/notes.txt"
ln -s "$T/here/notes.txt" "$T/here/closari-nightly-20200101T000000Z.dump.age"
name=$(cd "$T/here" && find . -type f -name '*.dump.age' -printf '%f')
serve list
[ "$CODE" = 0 ] && [ "$(printf '%s\n' "$OUT" | wc -l)" = 1 ] && has_text "$name"; ok "the list has the backups only" $?
for ask in "" "sh" "get notes.txt" "get ../here/notes.txt" "get /etc/passwd" "get $name; id" "get $name $name" "done nothing" "get closari-nightly-20200101T000000Z.dump.age" "get closari-weekly-20200101T000000Z.dump.age" $'list\nid' "rm $name"; do
  serve "$ask"
  [ "$CODE" != 0 ] && ! has_text "secret\|root:\|uid="; ok "refused: ${ask:0:40}" $?
done
[ ! -e "$T/fetched/last-fetch" ]; ok "and none of it counts as a fetch" $?

# what stays, and the alert
fresh_pull
old "$T/here" nightly $(seq 1 20)
old "$T/here" weekly $(seq 7 7 84)
for f in "$T/here/"*.dump.age; do echo x >"$f.sha256"; done
pull nightly
[ "$(count "$T/here" 'closari-nightly-*.dump.age')" = 14 ] && [ "$(count "$T/here" 'closari-nightly-*.sha256')" = 14 ]; ok "the newest 14 nightly ones stay" $?
[ "$(count "$T/here" 'closari-weekly-*.dump.age')" = 12 ]; ok "the weekly ones are not touched by it" $?
pull weekly
[ "$(count "$T/here" 'closari-weekly-*.dump.age')" = 8 ]; ok "the newest 8 weekly ones stay" $?
not_fetched() { grep -q '"code":"backupNotFetched","severity":"warn"' "$T/calls"; }
fresh_pull
pull nightly
! not_fetched; ok "no alert on the opening day" $?
touch -d '4 days ago' "$T/here/"*.dump.age
pull nightly
[ "$CODE" = 0 ] && not_fetched; ok "an alert when nobody ever came for 3 days, and the backup goes on" $?
fresh_pull
echo x >"$T/fetched/last-fetch"
touch -d '2 days ago' "$T/fetched/last-fetch"
pull nightly
! not_fetched; ok "none two days after a fetch" $?
touch -d '73 hours ago' "$T/fetched/last-fetch"
pull nightly
not_fetched && ! grep -q T0k3n "$T/calls"; ok "one after three days, its URL in no argument" $?
fresh_pull
backup nightly BACKUP_TARGET=pull BACKUP_DRILL=no
[ "$CODE" = 1 ] && ! grep -q '^docker exec' "$T/calls"; ok "a folder that nobody was allowed to read is a failure before any dump" $?

echo "$passed passed, $failed failed"
[ "$failed" = 0 ]
