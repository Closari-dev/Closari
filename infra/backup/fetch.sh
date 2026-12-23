#!/bin/sh
# Fetches the encrypted backups that are not here yet, checks each one's size and SHA-256, and tells the host that it has them. It
# deletes nothing, neither there nor here. For Linux and macOS; on Windows: fetch.ps1. Needs ssh, and no right on this computer.
#
#   fetch.sh closari-fetch@<host> <folder> [<key file>]        the key file is ~/.ssh/closari_fetch unless named
#
# By hand, or once a day by cron. The host must be known before: ssh -i <key file> closari-fetch@<host> list
set -eu
[ $# -ge 2 ] || { echo "usage: fetch.sh closari-fetch@<host> <folder> [<key file>]" >&2; exit 2; }
from=$1
to=$2
key=${3:-$HOME/.ssh/closari_fetch}
SSH=${CLOSARI_SSH:-ssh}
umask 077
mkdir -p "$to"
part=$to/.closari-fetch.part
trap 'rm -f "$part"' EXIT
# -n: ssh must not read the list that the loop below reads.
ask() { "$SSH" -n -i "$key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=20 "$from" "$1"; }
sum() { if command -v sha256sum >/dev/null 2>&1; then sha256sum <"$1"; else shasum -a 256 <"$1"; fi | cut -c 1-64; }
right() { [ "$(wc -c <"$1" | tr -d ' ')" = "$2" ] && [ "$(sum "$1")" = "$3" ]; }

list=$(ask list) || { echo "FAILED: the host does not give its list" >&2; exit 1; }
[ -n "$list" ] || { echo "FAILED: the host has no backups" >&2; exit 1; }
bad=0
new=0
last=
while read -r size want name; do
  # The names come from another computer: nothing but a backup's own name may become a file here.
  if ! printf '%s %s %s\n' "$size" "$want" "$name" |
    grep -qE '^[0-9]+ [0-9a-f]{64} closari-(nightly|weekly)-[0-9]{8}T[0-9]{6}Z\.dump\.age$'; then
    echo "FAILED: the host's list has a line that is no backup" >&2
    exit 1
  fi
  last=$name
  if [ -e "$to/$name" ]; then
    right "$to/$name" "$size" "$want" || { echo "DIFFERENT: $to/$name is not what the host has. Move it away and run this again" >&2; bad=1; }
    continue
  fi
  if ask "get $name" >"$part" && right "$part" "$size" "$want"; then
    mv "$part" "$to/$name"
    new=$((new + 1))
    echo "fetched $name ($size bytes)"
  else
    echo "FAILED: $name did not arrive whole" >&2
    bad=1
  fi
done <<E
$list
E
[ "$bad" = 0 ] || exit 1
ask "done $last" || { echo "FAILED: everything is here, but the host did not take note of it" >&2; exit 1; }
echo "$new new; everything up to $last is in $to"
