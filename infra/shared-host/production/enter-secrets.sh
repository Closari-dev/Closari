#!/usr/bin/env bash
# For the person who owns the alert channel, the backup key and the accounts at the outside services: asks for the webhook's address,
# the backup's public key, the two heartbeat addresses and the address of the registered node, shows none of them, tries the webhook with one message, and writes them
# into the settings in /etc/closari. Run it in your own terminal:
#
#   ssh -t <host> sudo /opt/closari-mainnet/repo/infra/shared-host/production/enter-secrets.sh
#
# With the word node behind it, it asks for the registered node only.
#
# prepare-mainnet.sh must have run before. Run it again to change a value; Enter alone keeps the one that is there.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=infra/shared-host/production/lib.sh
. "$HERE/lib.sh"
case "$#:${1:-}" in
  0:) only= ;;
  1:node) only=node ;;
  *) die "usage: $(basename "$0"), or $(basename "$0") node. Never a value there: it would be visible to others" ;;
esac
need_root
for s in indexer api keeper backup; do
  [ -f "$ENVS/$s.env" ] || die "$ENVS/$s.env does not exist: prepare-mainnet.sh comes before"
done

# ask <question>: one line that is not shown while it is typed or pasted.
ask() {
  local answer=
  printf '%s\n(it stays invisible; Enter alone changes nothing) ' "$1" >&2
  read -rs answer || true
  printf '\n' >&2
  # A paste can bring spaces and a line's end along.
  printf '%s' "$answer" | tr -d '[:space:]'
}

# A heartbeat service answers 200 to any message and shows it to nobody. As the webhook it would swallow every alert in silence.
is_heartbeat() {
  local saved s
  shopt -s nocasematch
  case $1 in
    https://hc-ping.com/* | https://*.hc-ping.com/* | https://healthchecks.io/* | https://*.healthchecks.io/* | https://cronitor.link/* | \
      https://*.cronitor.link/* | https://cronitor.io/* | https://nosnch.in/* | https://*.betterstack.com/api/*/heartbeat/* | \
      https://betteruptime.com/api/*/heartbeat/* | https://*.betteruptime.com/api/*/heartbeat/* | https://heartbeat.uptimerobot.com/* | \
      https://push.statuscake.com/* | https://*/api/push/*)
      shopt -u nocasematch
      return 0
      ;;
  esac
  shopt -u nocasematch
  for s in indexer keeper; do
    saved=$(env_value "$s" HEARTBEAT_URL)
    if [ -n "$saved" ] && [ "$1" = "$saved" ]; then return 0; fi
  done
  return 1
}

if [ -z "$only" ]; then
  step "1 of 5: the address of the alert webhook"
  url=$(ask "Paste the address of the WEBHOOK, where the alerts are to appear (Discord, Slack). It starts with https://")
  if [ -z "$url" ]; then
    say "  unchanged"
  elif [[ ! $url =~ ^https://([A-Za-z0-9.-]+)(:[0-9]+)?/[A-Za-z0-9._~:/?@!*+,\;=%\&-]+$ ]]; then
    die "that is no webhook address (https://...); nothing was changed"
  elif is_heartbeat "$url"; then
    die "that is a HEARTBEAT address, which belongs to question 3 or 4. This is question 1, the webhook of the channel for the alerts: a heartbeat service would take every alert and show it to nobody. Nothing was changed"
  else
    host=${BASH_REMATCH[1]}
    # The address goes to curl on stdin: other users of this computer can read every argument.
    code=$(printf 'url = "%s"\n' "$url" | curl -sS -o /dev/null -m 15 -w '%{http_code}' -K - -H 'content-type: application/json' \
      -d '{"text":"Closari: this channel gets the alerts from now on.","content":"Closari: this channel gets the alerts from now on."}' 2>/dev/null) || code=none
    case $code in
      2??) ;;
      *) die "$host did not take the test message (answer: $code); nothing was changed" ;;
    esac
    for s in indexer api keeper; do
      for key in ALERT_WEBHOOK_URL_CRITICAL ALERT_WEBHOOK_URL_WARN; do set_env "$s" "$key" "$url"; done
    done
    set_env backup BACKUP_ALERT_WEBHOOK_URL "$url"
    say "  $host took the test message, and the address is saved. Did the message reach your phone, with a sound?"
    say "  If not, turn on the notifications of the channel for every message, and run this again."
  fi

  step "2 of 5: the public key of the backups"
  key=$(ask "Paste the line that starts with age1 (from \"age-keygen -pq=false -o closari-backup.key\")")
  case $key in
    "") say "  unchanged" ;;
    *AGE-SECRET-KEY*) die "that is the PRIVATE key. It was not saved, and it must not leave your computer: paste the public one, which starts with age1" ;;
    age1pq1*) die "that is a post-quantum key, which this host's age cannot use; it was not saved. Make a classic one: age-keygen -pq=false -o <a new file>" ;;
    *)
      [[ $key =~ ^age1[0-9a-z]{58}$ ]] || die "that is no public key of age (age1 and 58 more characters); it was not saved"
      set_env backup BACKUP_AGE_RECIPIENT "$key"
      say "  saved"
      ;;
  esac

  # The indexer (with its watch of the timelock) and the keeper call an address each while they do their work. The service behind it
  # raises the alarm when the calls stop. Nothing is called here: after one signal it would miss the next ones until the switch.
  heartbeat() { # <service> <the other one> <question>
    local url
    url=$(ask "$3")
    if [ -z "$url" ]; then
      say "  unchanged"
    elif [[ ! $url =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?/[A-Za-z0-9._~:/?!*+,\;=%\&-]+$ ]]; then
      die "that is no heartbeat address (https://...); it was not saved"
    elif [ "$url" = "$(env_value "$1" ALERT_WEBHOOK_URL_CRITICAL)" ] || [ "$url" = "$(env_value "$1" ALERT_WEBHOOK_URL_WARN)" ]; then
      die "that is the WEBHOOK of the alerts, from question 1, and no heartbeat address. If it is the right heartbeat address, the webhook is wrong: run this again and answer question 1 anew. It was not saved"
    elif [ "$url" = "$(env_value "$2" HEARTBEAT_URL)" ]; then
      die "$2 has this address already. With one address for both, one of them could end unnoticed; it was not saved"
    else
      set_env "$1" HEARTBEAT_URL "$url"
      say "  saved. Nothing was called: whether it is right shows at the outside service, after the switch"
    fi
  }
  step "3 of 5 (optional): the heartbeat address for the indexer, from a service outside this host"
  heartbeat indexer keeper "Paste the HEARTBEAT address of the check for the indexer"
  step "4 of 5 (optional): the heartbeat address for the keeper"
  heartbeat keeper indexer "Paste the HEARTBEAT address of the check for the keeper, another one"

fi

# The second node of the indexer and the keeper: a registered plan at a provider. Its address holds the account's key. try-node.ts, which
# runs without any right on this host, gets it on stdin and asks the node for what the services need; only then is it saved.
step "5 of 5: the registered node of Base, for the indexer and the keeper"
url=$(ask "Paste the address of your app for BASE MAINNET at the node's provider. It starts with https:// and holds your key")
if [ -z "$url" ]; then
  say "  unchanged"
elif [[ ! $url =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._~/?=%\&-]*)?$ ]]; then
  die "that is no address of a node (https://...); it was not saved"
elif old_node "$url"; then
  die "that is a node of Robinhood Chain. Closari runs on Base: take the address of an app for Base mainnet. It was not saved"
else
  for s in indexer keeper; do
    # Two addresses at one provider fail together.
    if [ "$(node_host "$url")" = "$(node_host "$(env_value "$s" RPC_URL)")" ]; then
      die "that is the same provider as RPC_URL in $s.env, and both would fail together; it was not saved"
    fi
  done
  say "  asking the node, up to a minute:"
  # The service's own words only, and never what bun or systemd say when they fail: nothing here may repeat the address.
  if printf '%s' "$url" | systemd-run --quiet --wait --pipe --collect -p DynamicUser=yes -p RuntimeMaxSec=180 -p WorkingDirectory="$REPO" \
    "$BUN" run infra/shared-host/production/try-node.ts 2>/dev/null; then
    for s in indexer keeper; do set_env "$s" RPC_URL_SECONDARY "$url"; done
    say "  saved in indexer.env and keeper.env"
  else
    die "the node does not do what is MISSING above, so it was not saved. A plan that allows only 10 blocks of event logs is not enough"
  fi
fi

step "Done"
say "Nothing was shown and nothing is in the shell's history. If the mainnet services run already, they take new addresses after:"
say "  sudo systemctl restart closari-mainnet-indexer closari-mainnet-api closari-mainnet-keeper"
