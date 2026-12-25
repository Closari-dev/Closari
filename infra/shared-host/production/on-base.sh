#!/usr/bin/env bash
# Runs before each of mainnet's units starts (ExecStartPre), also after a reboot, and ends with an error when the host is half
# changed: Closari's mainnet is Base (8453), and settings or a deployment of Robinhood Chain (4663) must not come up beside it.
#
# It reads the deployment's record and the unit's own settings, and nothing else: no network, no node, no other service. A provider
# that is away at a restart must never keep the keeper from settling, nor the site from serving withdrawals. Whether a node really
# is Base is asked once, by the services' own --check during the switch.
#
# It runs as the service's user. It names settings, never a value.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=infra/shared-host/production/lib.sh
. "$HERE/lib.sh"

wrong=()
if [ -e "$OLD_DEPLOYED" ]; then wrong+=("$OLD_DEPLOYED is Robinhood Chain's: take it away"); fi
if ! record_of_base; then wrong+=("$DEPLOYED is missing, or not a deployment on Base"); fi
for name in RPC_URL RPC_URL_SECONDARY CLOSARI_RPC_URL; do
  if old_node "${!name:-}"; then wrong+=("$name is a node of Robinhood Chain: it has to be one of Base"); fi
done
# The MCP server reads through the API and has no factory in its settings.
if [ -n "${FACTORY_ADDRESS+set}" ] && ! same_address "$FACTORY_ADDRESS" "$(deployed_factory)"; then
  wrong+=("FACTORY_ADDRESS is not the factory of $DEPLOYED")
fi
if [ ${#wrong[@]} -gt 0 ]; then
  printf 'NOT STARTED, Closari runs on Base (8453): %s\n' "${wrong[@]}" >&2
  exit 1
fi
