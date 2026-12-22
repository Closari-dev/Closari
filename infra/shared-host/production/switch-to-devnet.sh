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

step "What must hold"
need "nginx: $NGX/devnet/locations.conf" test -s "$NGX/devnet/locations.conf"
need "the devnet's unit is installed" unit_exists closari-devnet
if [ ${#PROBLEMS[@]} -gt 0 ] && [ "$DRY" = 0 ]; then die "nothing was changed"; fi

step "The devnet replaces mainnet on this host"
say "  Open positions on chain 4663 stay there. Our keeper stops: a day that nobody settles within 2 hours of the bell is void."
confirm "stop mainnet"

step "Stop the units for chain 4663; their data stays"
for u in "${MAINNET_UNITS[@]}"; do if [ "$DRY" = 1 ] || unit_exists "$u"; then stop_unit "$u"; fi; done
stop_container "$PG_MAINNET"

step "Start what ran before the switch"
start_container "$PG_DEVNET"
units=("${DEVNET_UNITS[@]}")
if [ -s "$STATE/devnet-units" ]; then mapfile -t units <"$STATE/devnet-units"; fi
# The devnet itself is last in the list and starts before the services that use it.
for ((i = ${#units[@]} - 1; i >= 0; i--)); do
  if [ "$DRY" = 1 ] || unit_exists "${units[$i]}"; then start_unit "${units[$i]}"; fi
done
run rm -f "$STATE/devnet-units"

step "Serve it"
point_nginx devnet || die "nginx refused the devnet's configuration; it still serves the old one"

step "Done"
say "Check https://<domain>/api/v1/status, and the test network with the steps in infra/README.md, \"Public test network\"."
