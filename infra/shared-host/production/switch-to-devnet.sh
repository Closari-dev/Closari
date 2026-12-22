#!/usr/bin/env bash
# The way back from switch-to-mainnet.sh: stops and disables the units for chain 4663 (their data stays), starts the devnet
# units that ran before the switch, and points nginx at them again.
#
#   sudo infra/shared-host/production/switch-to-devnet.sh --dry-run    what it would do; changes nothing
#   sudo infra/shared-host/production/switch-to-devnet.sh
#
# WARNING: the contracts on chain 4663 go on without this host. No keeper of ours settles, sweeps or lists from then on,
# unless the hot spare runs elsewhere, and the public site shows the test network instead of people's positions.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=infra/shared-host/production/lib.sh
. "$HERE/lib.sh"
parse_args "$@"
need_root

devnet_unit() { local s; s=$(unit_state closari-devnet) && [ "$s" != absent ]; }
step "What must hold"
need "nginx: $NGX/devnet/locations.conf" test -s "$NGX/devnet/locations.conf"
need "nginx: $NGX/active is a link" test -L "$NGX/active"
need "Docker" docker info
need "the devnet's unit is installed" devnet_unit
if [ ${#PROBLEMS[@]} -gt 0 ] && [ "$DRY" = 0 ]; then die "nothing was changed"; fi

step "The devnet replaces mainnet on this host"
say "  Open positions on chain 4663 stay there. Our keeper stops: a day that nobody settles within 2 hours of the bell is void."
confirm "stop mainnet"

step "Stop the units for chain 4663; their data stays"
for u in "${MAINNET_UNITS[@]}"; do if [ "$DRY" = 1 ] || unit_exists "$u"; then stop_unit "$u"; fi; done
proved_down closari "${MAINNET_UNITS[@]}"
stop_container "$PG_MAINNET"

step "Start what ran before the switch"
start_container "$PG_DEVNET"
# From here on nothing stops the way back: mainnet is down, so nginx must get to the devnet. What is not back is named at the end.
late=()
# Only what the switch wrote down. Without that list nobody knows: a keeper that makes up prices must never run beside the price
# mirror, so then only the chain itself starts.
units=(closari-devnet)
if [ "$DRY" = 1 ]; then units=("${DEVNET_UNITS[@]}"); fi
if [ -e "$STATE/devnet-units" ]; then
  mapfile -t units <"$STATE/devnet-units"
elif [ "$DRY" = 0 ]; then
  late+=("the services: $STATE/devnet-units does not exist, so only closari-devnet was started")
fi
in_list() { [[ " ${units[*]} " == *" $1 "* ]]; }
# The indexer and the API end at once without it.
if [ "$DRY" = 0 ] && container_exists "$PG_DEVNET"; then database_answers "$PG_DEVNET" || late+=("$PG_DEVNET, which does not answer: docker logs $PG_DEVNET"); fi

# The mirror has rounds to catch up on after days without the devnet. A keeper that starts before it is done would settle a day
# on the last price before the pause. The line is looked for in this run of the mirror only.
mirror_is_up_to_date() {
  local run
  if [ "$DRY" = 1 ]; then say "  would wait for the mirror's line \"price mirror up to date\""; return 0; fi
  for _ in $(seq 60); do
    run=$(systemctl show -p InvocationID --value closari-price-mirror) || run=
    if [ -n "$run" ] && [[ $(journalctl -o cat --no-pager "_SYSTEMD_INVOCATION_ID=$run" 2>/dev/null) == *"price mirror up to date"* ]]; then
      say "  the price mirror is up to date"
      return 0
    fi
    sleep 5
  done
  return 1
}

# The chain is last in the list and starts before the services that use it.
for ((i = ${#units[@]} - 1; i >= 0; i--)); do
  u=${units[$i]}
  if [ "$u" = closari-keeper ] && in_list closari-price-mirror && ! mirror_is_up_to_date; then
    late+=("closari-keeper, held back: once journalctl -u closari-price-mirror says \"price mirror up to date\", run systemctl enable --now closari-keeper")
    continue
  fi
  start_unit "$u" || late+=("$u, which did not start")
done
if in_list closari-api; then wait_api 31337 24 || late+=("the test network's API, which does not answer for chain 31337"); fi
if [ "$DRY" = 0 ]; then
  sleep 5 # one that ends at once has ended by now
  for u in "${units[@]}"; do
    if [[ " ${late[*]} " == *" $u, "* ]]; then continue; fi
    if [ "$(unit_state "$u")" = running ]; then say "  $u runs"; else late+=("$u, which does not run: journalctl -u $u -n 30"); fi
  done
fi

step "Serve it"
point_nginx devnet || die "nginx did not change over to the devnet: systemctl status nginx"

if [ ${#late[@]} -gt 0 ]; then
  step "nginx serves the devnet, but this is not back"
  printf '  - %s\n' "${late[@]}"
  exit 1
fi
run rm -f "$STATE/devnet-units"

step "Done"
say "Check https://<domain>/api/v1/status, and the test network with the steps in infra/README.md, \"Public test network\"."
