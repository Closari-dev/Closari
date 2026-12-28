#!/usr/bin/env bash
# Mainnet replaces the devnet on the shared host: stops and disables the devnet, its services and the public test network
# (their data stays), installs and starts the units for Base, and points nginx at them. The way back is
# switch-to-devnet.sh. Run prepare-mainnet.sh before, and read infra/README.md, "Mainnet on the shared host".
#
#   sudo infra/shared-host/production/switch-to-mainnet.sh --dry-run    what it would do; changes nothing
#   sudo infra/shared-host/production/switch-to-mainnet.sh
#
# It refuses unless everything below holds, and names everything that does not. It never touches another project's vhost,
# container or unit.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=infra/shared-host/production/lib.sh
. "$HERE/lib.sh"
parse_args "$@"
need_root

# Every comparison below fails when a side of it is missing: nothing must not equal nothing.
same() { [ -n "$1" ] && [ "$1" = "$2" ]; }
lower() { tr '[:upper:]' '[:lower:]'; }
owned_by_root() { [ -d "$1" ] && [ "$(stat -c %U "$1")" = root ] && [ -z "$(find "$1" -maxdepth 1 -perm /022 -not -type l -print -quit)" ]; }
# The files that differ from the commit, by name. A git that fails is no clean checkout.
local_changes() {
  if [ ! -d "$REPO/.git" ]; then say "no checkout"; return 0; fi
  git -C "$REPO" status --porcelain --untracked-files=no 2>/dev/null || say "git does not answer"
}
right_bun() { same "$("$BUN" --version)" "$(cat "$REPO/.bun-version")"; }
# Exactly its own group, no login shell.
own_user() { [ "$(id -nG "$1")" = "$1" ] && [ "$(getent passwd "$1" | cut -d: -f7)" = /usr/sbin/nologin ]; }
env_mode() { [ "$(stat -c '%U:%G:%a' "$ENVS/$1.env")" = root:root:600 ]; }
geofence_strict() { [ "$(env_value api GEOFENCE_MODE)" = strict ]; }
country_map_fresh() { [ -n "$(find "$NGX/country/current/v4.map" -newermt '70 days ago' 2>/dev/null)" ]; }
limits_used() { cmp -s "$HERE/nginx-limits.conf" "$LIMITS"; }
country_map_used() { cmp -s "$HERE/country/nginx-country.conf" /etc/nginx/conf.d/closari-country.conf; }
# A key left empty in the example is one to fill in: the names are shown, never a value.
empty_keys() { grep -oE '^[A-Z0-9_]+=[[:space:]]*$' "$ENVS/$1.env" | tr -d '= ' | paste -sd ' ' -; }
no_old_node() { [ -z "$(old_nodes "$1")" ]; }
no_old_record() { [ ! -e "$OLD_DEPLOYED" ]; }
tokens_are_views() { same "$(env_value keeper TOKENS | lower)" "$(views_list | lower)"; }
# What nginx would serve is the build that was checked, and its headers are of the same build.
site_of_checkout() { diff -rq "$REPO/apps/site/dist" "$WEB" && cmp -s "$REPO/apps/site/dist/security-headers.conf" "$NGX/mainnet/headers.conf"; }
no_devnet_value() { ! grep -qE '^(MOCK_ROUNDS=true|RPC_URL(_SECONDARY)?=http://(127\.0\.0\.1|localhost))' "$ENVS/$1.env"; }
same_factory() { same_address "$(env_value "$1" FACTORY_ADDRESS)" "$(deployed_factory)"; }
same_block() { same "$(env_value "$1" START_BLOCK)" "$(deployed_block)"; }
# main.ts without a --check of its own would ignore the argument and start the service.
has_check() { grep -q -- '"--check"' "$REPO/$(entry "$1")"; }
# On a payment day or around a split a stock's multiplier changes, the day voids, and whoever knows the date can trade on that.
leaves_days_out() { grep -rqs leftOut --include='*.ts' "$REPO/apps/keeper/src" && [ -s "$REPO/packages/core/src/calendar/left-out.ts" ]; }
site_built() { [ -f "$WEB/index.html" ] && [ -n "$(deployed_factory)" ] && grep -rqi --include='*.js' "$(deployed_factory)" "$WEB/assets"; }
# -R, not -r: in sites-enabled stand links to the vhosts, and -r does not follow them.
vhost_has() { grep -REqs "^[^#]*$1[[:space:]]+$NGX/active/$2;" /etc/nginx/sites-enabled/; }
# nginx as it will be after the switch. In a mount namespace of its own mainnet's files lie over the devnet's, for this command only.
# It finds what the vhost still has twice (a /testnet/ location of its own, for example) before anything is stopped.
valid_with_mainnet() {
  # shellcheck disable=SC2016
  unshare -m sh -c 'mount --bind "$1/mainnet" "$1/devnet" && nginx -t' sh "$NGX"
}
backup_worked_once() { [ -s /var/lib/closari-backup/last-success-weekly ]; }
backup_is_fresh() { [ -n "$(find /var/lib/closari-backup/last-success -newermt '26 hours ago' 2>/dev/null)" ]; }
backup_goes_on() { systemctl is-enabled --quiet closari-backup-nightly.timer && systemctl is-enabled --quiet closari-backup-weekly.timer; }
# A real folder or file of that name could not be replaced by the link.
active_is_link() { [ -L "$NGX/active" ]; }
systemd_answers() { local u; for u in "${DEVNET_UNITS[@]}" "${MAINNET_UNITS[@]}"; do unit_state "$u" || return 1; done; }

entry() { if [ "$1" = mcp ]; then say apps/mcp/src/main-http.ts; else say "apps/$1/src/main.ts"; fi; }

# A service's own --check, as the service will run: its user, its env file and every limit of its unit.
service_check() {
  local props=() line
  while IFS= read -r line; do props+=(-p "$line"); done < <(
    sed -n '/^\[Service\]/,/^\[/p' "$HERE/closari-mainnet-$1.service" | grep -E '^[A-Z][A-Za-z]+=' | grep -vE '^(Exec|Restart)'
  )
  systemd-run --quiet --wait --pipe --collect -p RuntimeMaxSec=60 "${props[@]}" "$BUN" run "$(entry "$1")" --check "$CHAIN"
}

step "What must hold"
need "the checkout $REPO, owned by root and writable by nobody else" owned_by_root "$REPO"
changes=$(local_changes | sed -n 1,5p | paste -sd ' ' -)
need "the checkout has no local changes${changes:+ ($changes)}" test -z "$changes"
need "contracts/deployments/$CHAIN.json (the mainnet deploy wrote it)" test -s "$DEPLOYED"
need "it is a deployment on Base, with a factory" record_of_base
need "no deployment of Robinhood Chain (contracts/deployments/4663.json): Closari's mainnet is Base" no_old_record
need "the record's views are the ones in packages/core/src/chain.ts (bun run launch:docs, and the commit after it)" views_agree
need "$BUN in the version of .bun-version" right_bun
need "the dependencies are installed" test -d "$REPO/node_modules"
for s in "${SERVICES[@]}"; do need "the user closari-$s, without a login shell and in no other group" own_user "closari-$s"; done
need "Docker" docker info
need "the database container $PG_MAINNET" container_exists "$PG_MAINNET"
need "this build's keeper leaves out dividend payment days and splits (packages/core/src/calendar/left-out.ts)" leaves_days_out
need "the site build for Base in $WEB, with the deployed factory in it" site_built
need "the site and its headers are the checkout's build (prepare-mainnet.sh)" site_of_checkout
need "that build is for Base, with a view for every stock (bundle-check.mjs --mainnet)" build_for_base
need "nginx: $NGX/mainnet/locations.conf" test -s "$NGX/mainnet/locations.conf"
need "nginx: $NGX/mainnet/headers.conf" test -s "$NGX/mainnet/headers.conf"
need "nginx: $NGX/devnet/locations.conf, the way back" test -s "$NGX/devnet/locations.conf"
need "nginx: the site's vhost includes $NGX/active/locations.conf" vhost_has include locations.conf
need "nginx: the site's vhost includes $NGX/active/headers.conf" vhost_has include headers.conf
need "nginx: the site's vhost has the root $NGX/active/site" vhost_has root site
need "nginx: $NGX/active is a link" active_is_link
need "nginx: a country map that is not older than 70 days (country/update.sh)" country_map_fresh
need "nginx: /etc/nginx/conf.d/closari-country.conf is this version's" country_map_used
need "nginx: $LIMITS is this version's (prepare-mainnet.sh)" limits_used
need "nginx: it knows the country of some addresses in the US and Switzerland" "$HERE/country/try.sh" "$NGX/country/current"
need "the timer of the country map is enabled" systemctl is-enabled --quiet closari-country.timer
need "api.env has GEOFENCE_MODE=strict: without a country nobody opens a position" geofence_strict
need "nginx: the configuration as it is now is valid" nginx -t
need "nginx: the configuration with mainnet's files is valid" valid_with_mainnet
need "systemd says of every unit whether it exists and runs" systemd_answers
need "a whole backup of the mainnet database that worked (closari-backup@weekly)" backup_worked_once
need "the timers of the backup are enabled" backup_goes_on
for s in "${SERVICES[@]}"; do
  need "$ENVS/$s.env, root:root, mode 600" env_mode "$s"
  if [ -r "$ENVS/$s.env" ]; then
    empty=$(empty_keys "$s" || true)
    need "$s.env has a value for every key${empty:+ (empty: $empty)}" test -z "$empty"
    need "$s.env has nothing of the devnet in it" no_devnet_value "$s"
    old=$(old_nodes "$s")
    need "$s.env names nodes of Base, none of Robinhood Chain${old:+ (change: $old)}" no_old_node "$s"
    if [ "$s" != mcp ]; then need "$s.env names the deployed factory" same_factory "$s"; fi
    case $s in indexer | keeper) need "$s.env starts at the deployment's block" same_block "$s" ;; esac
    if [ "$s" = keeper ]; then need "keeper.env sends through a node that knows its transactions (TX_RPC=secondary, not base-rpc.publicnode.com)" keeper_sends_well; fi
    if [ "$s" = api ]; then need "api.env has such a node for the relayer (RPC_URL, not base-rpc.publicnode.com)" api_sends_well; fi
    if [ "$s" = keeper ]; then need "keeper.env has the views of the record as TOKENS, not the stock tokens themselves" tokens_are_views; fi
  fi
  need "this build's $s has a --check" has_check "$s"
done

# What the script did when it ends. Before the switch itself it leaves the host as it was: a database that it started is stopped
# again. After it, it says how to go on.
started_database=0
switching=0
ended() {
  if [ "$switching" = 1 ]; then
    say "STOP: the switch did not finish. The devnet's data is untouched. Go back with $HERE/switch-to-devnet.sh, or fix the cause and run this again." >&2
  elif [ "$started_database" = 1 ]; then
    docker stop "$PG_MAINNET" >/dev/null && say "  $PG_MAINNET is stopped again"
  fi
}
trap ended EXIT

if [ ${#PROBLEMS[@]} -eq 0 ] || [ "$DRY" = 1 ]; then
  step "The database, which the checks need, and a backup of it from the last 26 hours"
  # On the devnet's days it is stopped, and the timers find nothing to back up. What changed since the last backup is saved now.
  if [ "$DRY" = 1 ]; then
    say "  would start $PG_MAINNET if it is stopped, and run closari-backup@nightly if the last backup is older"
  else
    if container_runs "$PG_MAINNET"; then
      say "  $PG_MAINNET runs"
    else
      started_database=1
      run docker start "$PG_MAINNET"
    fi
    database_answers "$PG_MAINNET" || die "$PG_MAINNET does not answer (docker logs $PG_MAINNET); nothing was changed"
    if ! backup_is_fresh; then run systemctl start closari-backup@nightly || true; fi
    need "a backup from the last 26 hours (else: journalctl -u closari-backup@nightly -n 30)" backup_is_fresh
  fi
fi

if [ ${#PROBLEMS[@]} -eq 0 ] || [ "$DRY" = 1 ]; then
  step "Each service's own check, with its unit's user and limits"
  for s in "${SERVICES[@]}"; do
    if [ "$DRY" = 1 ]; then
      say "  would run: $(entry "$s") --check $CHAIN"
    elif service_check "$s"; then
      say "  ok       $s --check"
    else
      say "  MISSING  $s --check passes"
      PROBLEMS+=("$s --check passes")
    fi
  done
fi

if [ ${#PROBLEMS[@]} -gt 0 ]; then
  step "${#PROBLEMS[@]} of these do not hold"
  printf '  - %s\n' "${PROBLEMS[@]}"
  [ "$DRY" = 1 ] || die "nothing was changed"
fi

step "Mainnet replaces the devnet and the public test network"
if [ -d "$REPO/.git" ]; then say "  commit $(git -C "$REPO" rev-parse HEAD 2>/dev/null || say unknown)"; fi
if [ -s "$DEPLOYED" ]; then say "  factory $(deployed_factory), block $(deployed_block)"; fi
if [ "$(env_value backup BACKUP_TARGET 2>/dev/null)" = pull ]; then
  fetched=$(date -u -r /var/lib/closari-fetch/state/last-fetch '+%Y-%m-%d %H:%M UTC' 2>/dev/null) || fetched=never
  say "  BACKUPS STAY ON THIS HOST until another computer fetches them (BACKUP_TARGET=pull). Last fetch: $fetched."
  say "  If this disk dies before the next fetch, everything since the last one is lost for good: API keys, their stake links, trade intents"
  say "  and relays. Positions, money and results are on the chain, and are not touched by it."
fi
confirm "$CHAIN"

# From here on a failure leaves the host between the two, and the database is mainnet's, whoever started it (ended).
switching=1
started_database=0

step "Stop the devnet, its services and the public test network; their data stays"
run install -d -m 755 "$STATE"
if [ "$DRY" = 0 ] && [ ! -e "$STATE/devnet-units" ]; then
  : >"$STATE/devnet-units.new"
  for u in "${DEVNET_UNITS[@]}"; do if unit_runs "$u"; then say "$u" >>"$STATE/devnet-units.new"; fi; done
  mv "$STATE/devnet-units.new" "$STATE/devnet-units"
fi
for u in "${DEVNET_UNITS[@]}"; do if [ "$DRY" = 1 ] || unit_exists "$u"; then stop_unit "$u"; fi; done
proved_down closari-mainnet "${DEVNET_UNITS[@]}"
stop_container "$PG_DEVNET"

step "Install and start the units for Base"
for s in "${SERVICES[@]}"; do run install -m 644 "$HERE/closari-mainnet-$s.service" /etc/systemd/system/; done
run systemctl daemon-reload
start_container "$PG_MAINNET"
start_unit closari-mainnet-indexer
start_unit closari-mainnet-api
wait_api "$CHAIN" 60 || die "mainnet's API does not answer"
start_unit closari-mainnet-mcp
start_unit closari-mainnet-keeper

step "Serve it: the site, /api/ and /mcp for mainnet, and nothing under /testnet/"
point_nginx mainnet || die "nginx does not serve mainnet"
switching=0

step "Done"
say "Check from another computer: the site, https://<domain>/api/v1/status (cursor near the head, no critical alert),"
say "https://<domain>/testnet/rpc (404), and journalctl -u closari-mainnet-keeper -n 20. Then go on in infra/runbook-host.md."
