#!/usr/bin/env bash
# Dumps the mainnet database, encrypts it to a public key, and copies it off this host. Run by the timers
# (closari-backup@.service); by hand: sudo systemctl start closari-backup@nightly.
#
#   nightly   the tables that only the API writes (keys, links, intents, relays): nothing else can bring them back
#   weekly    the whole database: a shorter way back than reading the chain again
#
# BACKUP_TARGET=pull: it stays here, and another computer fetches it (allow-fetch.sh, serve.sh, fetch.ps1, fetch.sh).
#
# The dump is never on a disk unencrypted. The private key is not on this host, so nobody here can read a backup.
# Settings: infra/backup/backup.env.example.
set -euo pipefail
umask 077

KIND=${1:-}
case $KIND in
  nightly) WHAT=(-t public.api_keys -t public.api_key_links -t public.trade_intents -t public.relays) ;;
  weekly) WHAT=() ;;
  *)
    echo "usage: backup.sh nightly|weekly" >&2
    exit 2
    ;;
esac
DIR=${BACKUP_DIR:-/var/backups/closari}
STATE=${BACKUP_STATE:-/var/lib/closari-backup}
CONTAINER=${BACKUP_CONTAINER:-closari-mainnet-postgres}
DATABASE=${BACKUP_DATABASE:-closari}
KEEP_DAYS=${BACKUP_KEEP_DAYS:-14}
FETCHED=${BACKUP_FETCH_STATE:-/var/lib/closari-fetch/state}/last-fetch
KEYS=${BACKUP_SSH_DIR:-/etc/closari/backup}
TARGET=${BACKUP_TARGET:-}
TARGET=${TARGET%/}
STEP="reading the settings"
PART=

say() { printf '%s\n' "$*"; }
# One post, whose URL is in no argument list. The text is the script's own: no tool's output, no setting's value.
post() { # <code> <key> <message>
  [ -n "${BACKUP_ALERT_WEBHOOK_URL:-}" ] || return 0
  local msg=$3
  # text and content: what Slack and Discord show, as in the services' own posts.
  printf 'url = "%s"\n' "$BACKUP_ALERT_WEBHOOK_URL" |
    curl -fsS -o /dev/null -m 10 --retry 2 -K - -H 'content-type: application/json' \
      -d "{\"alert\":\"$2\",\"code\":\"$1\",\"severity\":\"warn\",\"msg\":\"$msg\",\"text\":\"WARN: $msg\",\"content\":\"WARN: $msg\"}" 2>/dev/null ||
    say "the alert webhook did not take the post"
}
ended() {
  local code=$?
  [ -z "$PART" ] || rm -f "$PART"
  if [ "$code" != 0 ]; then
    say "FAILED: the $KIND backup, while $STEP" >&2
    post backupFailed "backupFailed:$KIND" "The $KIND backup failed while $STEP"
  fi
}
trap ended EXIT
stop() {
  STEP=$1
  exit 1
}

case ${BACKUP_AGE_RECIPIENT:-} in
  age1*) ;;
  *) stop "reading BACKUP_AGE_RECIPIENT, which must be an age public key (age1...)" ;;
esac
# A folder on another host, and never that host's root: "host:" and "host:/" would be, for a key that is not tied to a folder.
good_target() {
  if [[ $TARGET == *:* ]]; then [[ ${TARGET#*:} == *[!/]* ]]; else [ -n "$TARGET" ] && [ "${BACKUP_DRILL:-}" = true ]; fi
}
[ "$TARGET" = pull ] || good_target ||
  stop "reading BACKUP_TARGET, which must be a folder on another host (user@host:folder, or user@host:./), or the word pull"
[[ $KEEP_DAYS =~ ^[1-9][0-9]*$ ]] || stop "reading BACKUP_KEEP_DAYS, which must be a number of days"

mkdir -p "$DIR" "$STATE"
exec 9>"$STATE/lock"
flock -w 3600 9 || stop "waiting for another backup"

RUNNING=$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null) || RUNNING=unknown
if [ "$RUNNING" != true ]; then
  # On the devnet's days mainnet's database is stopped on purpose, and nothing in it changes. That is so only when Docker says
  # "stopped" and systemd says "not set up": no answer from either is a failure, not a day off.
  SETUP=$(systemctl is-enabled closari-mainnet-indexer 2>/dev/null) || true
  case $RUNNING:$SETUP in
    false:disabled | false:not-found)
      say "$CONTAINER is stopped and mainnet is not set up: nothing to back up"
      exit 0
      ;;
  esac
  stop "looking for the running database"
fi

if [ "$TARGET" = pull ]; then
  # root writes, one user reads: allow-fetch.sh sets this up. Its group comes to new files by itself (setgid).
  if [ "${BACKUP_DRILL:-}" != true ] && [ "$(stat -c '%U:%G:%a' "$DIR")" != root:closari-fetch:2750 ]; then
    stop "looking at $DIR, which the computer that fetches cannot read (allow-fetch.sh)"
  fi
  # Three days without a fetch: the only copies are on this disk. The oldest file says since when, if nobody ever came.
  SINCE=$FETCHED
  [ -e "$SINCE" ] || SINCE=$(find "$DIR" -maxdepth 1 -name 'closari-*.dump.age' -printf '%T@ %p\n' | sort -n | sed -n '1s/^[^ ]* //p')
  if [ -n "$SINCE" ] && [ -z "$(find "$SINCE" -newermt '3 days ago')" ]; then
    say "nobody has fetched a backup for three days"
    post backupNotFetched backupNotFetched "No computer has fetched the backups for 3 days, so the only copies are on the host's own disk. Run fetch.ps1 or fetch.sh"
  fi
fi

NAME=closari-$KIND-$(date -u +%Y%m%dT%H%M%SZ).dump.age
PART=$DIR/.$NAME.part
STEP="dumping and encrypting the database"
docker exec "$CONTAINER" pg_dump -U postgres -Fc "${WHAT[@]}" "$DATABASE" | age -r "$BACKUP_AGE_RECIPIENT" >"$PART"
[ "$(head -c 21 "$PART")" = age-encryption.org/v1 ] || stop "checking the encrypted file"
if [ "$TARGET" = pull ]; then
  sha256sum <"$PART" | cut -c 1-64 >"$DIR/$NAME.sha256"
  chmod 640 "$PART" "$DIR/$NAME.sha256"
fi
mv "$PART" "$DIR/$NAME"
PART=
SIZE=$(stat -c %s "$DIR/$NAME")

written() {
  STEP="writing the stamp"
  local stamp
  for stamp in last-success "last-success-$KIND"; do
    printf '%s %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$NAME" "$SIZE" >"$STATE/$stamp.new"
    chmod 644 "$STATE/$stamp.new"
    mv "$STATE/$stamp.new" "$STATE/$stamp"
  done
}

if [ "$TARGET" = pull ]; then
  STEP="removing old backups"
  if [ "$KIND" = nightly ]; then KEEP=14; else KEEP=8; fi
  find "$DIR" -maxdepth 1 -type f -printf '%f\n' | { grep -xE "closari-$KIND-[0-9]{8}T[0-9]{6}Z\.dump\.age" || true; } |
    sort -r | tail -n +$((KEEP + 1)) | while read -r name; do rm -f "$DIR/$name" "$DIR/$name.sha256"; done
  written
  say "$NAME: $SIZE bytes, on this host only until it is fetched (last fetch: $(date -u -r "$FETCHED" '+%Y-%m-%d %H:%M UTC' 2>/dev/null || echo never))"
  exit 0
fi

SSH="ssh -i $KEYS/id_ed25519 -o UserKnownHostsFile=$KEYS/known_hosts -o StrictHostKeyChecking=yes -o BatchMode=yes -o ConnectTimeout=20"
# <size> <name> of each backup on the other host.
there() { rsync --list-only --no-human-readable -e "$SSH" "$TARGET/" | awk '$NF ~ /^closari-.*\.dump\.age$/ { print $2, $NF }'; }

STEP="copying to the other host"
rsync -t --chmod=F600 -e "$SSH" "$DIR/$NAME" "$TARGET/"
STEP="checking the copy on the other host"
COPIES=$(there)
grep -qxF "$SIZE $NAME" <<<"$COPIES" || stop "checking the copy on the other host"

# Of the names on stdin, this kind's backups from before KEEP_DAYS. The newest two always stay: after weeks without a new
# backup the old ones are all there is. Only names are compared, never a folder with a folder: an empty disk here must not
# empty the other host.
expired() {
  local oldest name time
  oldest=$(date -u -d "$KEEP_DAYS days ago" +%Y%m%dT%H%M%SZ)
  { grep -xE "closari-$KIND-[0-9]{8}T[0-9]{6}Z\.dump\.age" || true; } | sort -r | tail -n +3 | while read -r name; do
    time=${name#"closari-$KIND-"}
    if [[ ${time%.dump.age} < $oldest ]]; then printf '%s\n' "$name"; fi
  done
}
STEP="removing old backups"
find "$DIR" -maxdepth 1 -type f -printf '%f\n' | expired | while read -r name; do rm -f "$DIR/$name"; done
OLD=$(awk '{ print $2 }' <<<"$COPIES" | expired)
if [ -n "$OLD" ]; then
  EMPTY=$(mktemp -d)
  # Names that do not exist in the empty folder: rsync removes exactly these on the other host.
  rsync -r --delete-missing-args --files-from=<(printf '%s\n' "$OLD") -e "$SSH" "$EMPTY/" "$TARGET/"
  rmdir "$EMPTY"
fi

written
say "$NAME: $SIZE bytes, here and on the other host"
