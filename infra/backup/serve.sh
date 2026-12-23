#!/usr/bin/env bash
# What the key of the computer that fetches backups may do on this host, and nothing else (BACKUP_TARGET=pull). sshd runs this for
# every connection with that key, whatever the other side asks for: allow-fetch.sh ties the key to it. It runs as the user
# closari-fetch, who can read the encrypted backups and write nothing but the time of the last fetch.
#
#   list          size, SHA-256 and name of each backup, oldest first
#   get <name>    that file
#   done <name>   the other side has everything up to that file, checked
set -euo pipefail
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export LC_ALL=C
DIR=${CLOSARI_BACKUPS:-/var/backups/closari}
STATE=${CLOSARI_FETCH_STATE:-/var/lib/closari-fetch/state}
NAME='closari-(nightly|weekly)-[0-9]{8}T[0-9]{6}Z\.dump\.age'

refuse() {
  echo "only: list, get <backup>, done <backup>" >&2
  exit 2
}
ask=${SSH_ORIGINAL_COMMAND:-}
if [ "$ask" = list ]; then
  # The sum is the one that backup.sh wrote when it made the file, so a disk that changes a file later is noticed too.
  find "$DIR" -maxdepth 1 -type f -printf '%f %s\n' | { grep -E "^$NAME [0-9]+\$" || true; } |
    sed -E 's/^(closari-[a-z]+-)([0-9TZ]+)/\2 \1\2/' | sort | while read -r _ name size; do
    sum=$(head -c 64 "$DIR/$name.sha256" 2>/dev/null) || continue
    if [[ $sum =~ ^[0-9a-f]{64}$ ]]; then printf '%s %s %s\n' "$size" "$sum" "$name"; fi
  done
elif [[ $ask =~ ^(get|done)\ ($NAME)$ ]]; then
  name=${BASH_REMATCH[2]}
  if [ ! -f "$DIR/$name" ] || [ -L "$DIR/$name" ]; then
    echo "there is no such backup" >&2
    exit 1
  fi
  if [ "${BASH_REMATCH[1]}" = get ]; then
    cat "$DIR/$name"
  else
    printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$name" >"$STATE/last-fetch.new"
    mv "$STATE/last-fetch.new" "$STATE/last-fetch"
  fi
else
  refuse
fi
