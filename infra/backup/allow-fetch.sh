#!/usr/bin/env bash
# Sets up the pull mode of the backups: another computer fetches them from here, for when no other host is always on.
#
#   sudo infra/backup/allow-fetch.sh < closari_fetch.pub
#
# stdin is the PUBLIC ssh key of the computer that fetches (fetch.ps1 or fetch.sh). It replaces the key that was allowed before. That
# key can list and read the encrypted backups through serve.sh, and nothing else: no shell, no other file, no forwarding. Then this
# sets BACKUP_TARGET=pull. sshd's own configuration is not touched.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=infra/shared-host/production/lib.sh
. "$HERE/../shared-host/production/lib.sh"
[ $# = 0 ] || die "usage: $(basename "$0") < <public key file>"
need_root
cd / # the caller's folder can be closed to the user below, and find wants to go back to it
FETCHER=closari-fetch
HOME_DIR=/var/lib/closari-fetch
DIR=/var/backups/closari
[ -f "$ENVS/backup.env" ] || die "$ENVS/backup.env does not exist: prepare-mainnet.sh comes before"

key=$(tr -d '\r') # Windows can end the line with one
[[ $key != *PRIVATE* ]] || die "that is a PRIVATE key. Nothing was saved; make a new pair, and send the file that ends in .pub"
[[ $key =~ ^(ssh-ed25519\ [A-Za-z0-9+/]{60,80}=*)(\ [^$'\n']*)?$ ]] ||
  die "stdin is not one public key of the kind ssh-ed25519 (ssh-keygen -t ed25519)"
key=${BASH_REMATCH[1]}

step "The user $FETCHER, who reads the encrypted backups and nothing else"
if id "$FETCHER" >/dev/null 2>&1; then
  say "  exists"
else
  # A shell, because sshd starts the one command through it. No password can ever match "*".
  run useradd --system --user-group --no-create-home --home-dir "$HOME_DIR" --shell /bin/sh "$FETCHER"
  run usermod -p '*' "$FETCHER"
fi
[ "$(id -nG "$FETCHER")" = "$FETCHER" ] || die "$FETCHER is in other groups too: $(id -nG "$FETCHER")"
# Its home and its key are root's, so it cannot let anybody else in.
run install -d -m 755 -o root -g root "$HOME_DIR" "$HOME_DIR/.ssh"
run install -d -m 755 -o "$FETCHER" -g "$FETCHER" "$HOME_DIR/state"
printf 'restrict,command="%s" %s\n' "$HERE/serve.sh" "$key" >"$HOME_DIR/.ssh/authorized_keys.new"
chmod 644 "$HOME_DIR/.ssh/authorized_keys.new"
mv "$HOME_DIR/.ssh/authorized_keys.new" "$HOME_DIR/.ssh/authorized_keys"

step "The folder: root writes, $FETCHER reads"
# setgid: new files get the group by themselves. The backup's unit has no right to change a group.
run install -d -m 2750 -o root -g "$FETCHER" "$DIR"
set_env backup BACKUP_TARGET pull

step "Can $FETCHER reach it"
if ! runuser -u "$FETCHER" -- env SSH_ORIGINAL_COMMAND=list "$HERE/serve.sh" >/dev/null; then die "$FETCHER cannot run $HERE/serve.sh"; fi
say "  ok"
limits=$(sshd -T 2>/dev/null | grep -iE '^(allowusers|allowgroups|denyusers|denygroups) ' || true)
if [ -n "$limits" ]; then
  say "  LOOK: this host's sshd lets only some users in, and that is not changed here. $FETCHER must be among them:"
  printf '%s\n' "$limits" | sed 's/^/    /'
fi

step "Done"
say "The other computer fetches with infra/backup/fetch.ps1 (Windows) or fetch.sh. This host's own key, to compare there:"
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub || true
