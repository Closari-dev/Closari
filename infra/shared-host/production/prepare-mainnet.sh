#!/usr/bin/env bash
# Prepares the shared host for mainnet beside the running devnet: a user for each service, the folders, a database container of its
# own, one env file per service, the migrations, and nginx's files for the switch. It starts no Closari service and serves
# nothing. Running it again is safe: it keeps every password, env file and database that exists.
#
#   sudo infra/shared-host/production/prepare-mainnet.sh --dry-run    what it would do; changes nothing
#   sudo infra/shared-host/production/prepare-mainnet.sh
#   sudo infra/shared-host/production/prepare-mainnet.sh --site-only  while mainnet runs: puts the checkout's site build, its headers and
#                                                                     nginx's locations and limits in place; no service, database or setting is touched
#
# Before it: the checkout of the release in /opt/closari-mainnet/repo, with its dependencies and the site build for Base,
# and Bun in /opt/closari-mainnet/bin/bun (infra/README.md, "Mainnet on the shared host").
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=infra/shared-host/production/lib.sh
. "$HERE/lib.sh"
SITE_ONLY=0
rest=()
for a in "$@"; do if [ "$a" = --site-only ]; then SITE_ONLY=1; else rest+=("$a"); fi; done
parse_args "${rest[@]}"
need_root
PG_IMAGE=timescale/timescaledb:2.32.3-pg16@sha256:753531ae62fe50d3c9c0820b495521fac46652da6b6f21de634ab081114a8f7b
ROLES=$REPO/infra/postgres-init/10-roles.sh
PASSWORDS=$ENVS/postgres # root only: the services get theirs in DATABASE_URL

# It takes the place of the site that is served, so half a build, or one for other contracts, must not pass.
site_built() {
  local dist=$REPO/apps/site/dist
  [ -s "$dist/security-headers.conf" ] && [ -s "$dist/index.html" ] && [ -d "$dist/assets" ] || return 1
  [ -n "$(deployed_factory)" ] && grep -rqi --include='*.js' "$(deployed_factory)" "$dist/assets"
}
step "What must hold"
need "the checkout $REPO" test -d "$REPO/.git"
need "the dependencies are installed" test -d "$REPO/node_modules"
need "$BUN" test -x "$BUN"
# Before the contracts are deployed there is no factory to build the site for: everything else is prepared all the same.
no_old_record() { [ ! -e "$OLD_DEPLOYED" ]; }
need "no deployment of Robinhood Chain (contracts/deployments/4663.json): Closari's mainnet is Base" no_old_record
if [ -e "$DEPLOYED" ]; then
  need "contracts/deployments/$CHAIN.json is a deployment on Base, with a factory" record_of_base
  need "the record's views are the ones in packages/core/src/chain.ts (bun run launch:docs, and the commit after it)" views_agree
  need "the site build for the deployed factory in $REPO/apps/site/dist" site_built
  need "that build is for Base, with a view for every stock (bundle-check.mjs --mainnet)" build_for_base
fi
serves_mainnet() { [ "$(readlink "$NGX/active")" = mainnet ] && [ -d "$WEB" ] && [ -s "$NGX/mainnet/locations.conf" ] && [ -s "$NGX/mainnet/headers.conf" ]; }
if [ "$SITE_ONLY" = 1 ]; then
  need "the contracts' record, contracts/deployments/$CHAIN.json" test -s "$DEPLOYED"
  need "nginx serves mainnet (before the switch: this script without --site-only)" serves_mainnet
  if [ ${#PROBLEMS[@]} -gt 0 ] && [ "$DRY" = 0 ]; then die "nothing was changed"; fi

  step "The site, its headers and nginx's locations"
  # Two folders change places in one step where mv can do that (coreutils 9.5), else in steps that follow at once.
  trade_places() { mv -T --exchange "$1" "$2" 2>/dev/null || { mv -T "$1" "$1.tmp" && mv -T "$2" "$1" && mv -T "$1.tmp" "$2"; }; }
  files_of_before() {
    local f
    for f in locations headers; do mv "$NGX/mainnet/$f.conf.old" "$NGX/mainnet/$f.conf"; done
    if [ -e "$LIMITS.old" ]; then mv "$LIMITS.old" "$LIMITS"; else rm -f "$LIMITS"; fi
  }
  run rm -rf "$WEB.new"
  run cp -r "$REPO/apps/site/dist" "$WEB.new"
  # A page that is open goes on loading the parts of its own build. Their names hold a hash, so they never clash with the new ones.
  if [ "$DRY" = 1 ]; then
    say "  would keep the parts of earlier builds that the new one does not have"
  else
    for f in "$WEB"/assets/*; do
      if [ -f "$f" ] && [ ! -e "$WEB.new/assets/${f##*/}" ]; then cp -p "$f" "$WEB.new/assets/"; fi
    done
  fi
  for f in locations headers; do run cp -p "$NGX/mainnet/$f.conf" "$NGX/mainnet/$f.conf.old"; done
  # nginx reads *.conf in that folder, so the copy beside it does nothing.
  run rm -f "$LIMITS.old"
  if [ -e "$LIMITS" ]; then run cp -p "$LIMITS" "$LIMITS.old"; fi
  run install -D -m 644 "$HERE/nginx-limits.conf" "$LIMITS"
  run install -m 644 "$HERE/nginx-locations.conf" "$NGX/mainnet/locations.conf"
  run install -m 644 "$REPO/apps/site/dist/security-headers.conf" "$NGX/mainnet/headers.conf"
  if ! run nginx -t; then
    files_of_before
    die "nginx does not take the new files; the old ones are back, and visitors saw nothing"
  fi
  run trade_places "$WEB.new" "$WEB"
  if ! run reload_nginx; then
    trade_places "$WEB.new" "$WEB"
    files_of_before
    reload_nginx || true
    die "nginx did not change over; the old site and the old files are back"
  fi
  run rm -rf "$WEB.old"
  run mv "$WEB.new" "$WEB.old"
  step "Done"
  say "The site is the checkout's build. No service was touched: one whose own code changed has to be restarted (infra/runbook-host.md)."
  exit 0
fi
need "$ROLES" test -s "$ROLES"
need "Docker" docker info
# The migrations below can take rights away that an older API still uses.
api_is_down() { local s; s=$(unit_state closari-mainnet-api) && [ "$s" != running ]; }
need "closari-mainnet-api does not run (an update stops it before: infra/runbook-host.md)" api_is_down
if [ ${#PROBLEMS[@]} -gt 0 ] && [ "$DRY" = 0 ]; then die "nothing was changed"; fi

step "A user for each service: no login, no home, no extra group"
for s in "${SERVICES[@]}"; do
  if id "closari-$s" >/dev/null 2>&1; then
    say "  closari-$s exists"
  else
    run useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "closari-$s"
  fi
done
if id closari >/dev/null 2>&1; then say "  closari, from an earlier version of this script, is not used any more and owns nothing"; fi

step "Folders"
run install -d -m 755 "$MAIN" "$NGX" "$NGX/mainnet" "$(dirname "$WEB")"
run install -d -m 700 -o root -g root "$ENVS"
run install -d -m 700 "$PASSWORDS"
run chown -R root:root "$REPO" "$MAIN/bin"
run chmod -R go-w "$REPO" "$MAIN/bin"

# An env file from its section of production.env.example ("# ===== <name>.env").
section() { awk -v want="# ===== $1.env" '/^# =====/ { on = ($0 == want) } on' "$HERE/production.env.example"; }
step "Env files, root's alone; one that exists keeps its settings"
for s in "${SERVICES[@]}"; do
  if [ "$DRY" = 1 ]; then say "  would write $ENVS/$s.env from production.env.example if it does not exist"; continue; fi
  if [ -e "$ENVS/$s.env" ]; then
    say "  $ENVS/$s.env exists"
  else
    (umask 077 && section "$s" >"$ENVS/$s.env")
    say "  $ENVS/$s.env"
  fi
  # Also for a file of an earlier version, which the group closari could read.
  chown root:root "$ENVS/$s.env"
  chmod 600 "$ENVS/$s.env"
done

step "The database: a container of its own on 127.0.0.1:$PG_PORT"
for p in postgres indexer api; do
  if [ "$DRY" = 1 ]; then say "  would make $PASSWORDS/$p if it does not exist"; continue; fi
  [ -s "$PASSWORDS/$p" ] || (umask 077 && openssl rand -hex 24 >"$PASSWORDS/$p")
done
if container_exists "$PG_MAINNET"; then
  run docker start "$PG_MAINNET"
else
  # The superuser's password is read from a mounted file, so it is in no argument list and not in docker inspect.
  run docker run -d --name "$PG_MAINNET" --restart unless-stopped -p "127.0.0.1:$PG_PORT:5432" \
    --memory 512m --memory-swap 512m \
    -e POSTGRES_PASSWORD_FILE=/run/secrets/postgres_password -e POSTGRES_DB=closari -e TIMESCALEDB_TELEMETRY=off \
    -v "$PASSWORDS/postgres:/run/secrets/postgres_password:ro" -v "$MAIN/pgdata:/var/lib/postgresql/data" \
    "$PG_IMAGE" postgres -c shared_buffers=128MB -c work_mem=4MB -c max_connections=30 -c max_worker_processes=8 \
    -c timescaledb.max_background_workers=2 -c timescaledb.enable_job_execution_logging=off \
    -c timescaledb.telemetry_level=off
fi
if [ "$DRY" = 1 ]; then
  say "  would wait for it, create the roles closari_indexer and closari_api, and make the indexer the owner"
else
  database_answers "$PG_MAINNET" || die "$PG_MAINNET did not become ready (docker logs $PG_MAINNET)"
  # The passwords reach psql through the environment: never an argument, never the SQL's text, which Postgres would log.
  INDEXER_DB_PASSWORD=$(cat "$PASSWORDS/indexer") API_DB_PASSWORD=$(cat "$PASSWORDS/api") \
    docker exec -i -e INDEXER_DB_PASSWORD -e API_DB_PASSWORD -e POSTGRES_USER=postgres -e POSTGRES_DB=closari \
    "$PG_MAINNET" sh -s <"$ROLES" >/dev/null
fi
for s in indexer api; do
  set_env "$s" DATABASE_URL "postgres://closari_$s:$(cat "$PASSWORDS/$s" 2>/dev/null || true)@127.0.0.1:$PG_PORT/closari"
done

# Made here, so that nobody has to handle them. They hold gas money only and have no role: a lost one is replaced by a new one. Only
# a line that is there and empty gets a key. One that has a value is never touched, and one that was taken out stays out.
gas_key() {
  local env=$1 name=$2 who=$3 line key address
  if [ "$DRY" = 1 ]; then say "  would make $name in $env.env if its line is empty, and print the address"; return 0; fi
  line=$(grep "^$name=" "$ENVS/$env.env" | tail -n 1) || [ -r "$ENVS/$env.env" ] || die "$ENVS/$env.env cannot be read"
  case $line in
    "") say "  $who: no $name in $env.env, so it gets none"; return 0 ;;
    "$name=")
      key=0x$(openssl rand -hex 32)
      [ ${#key} = 66 ] || die "openssl made no key"
      set_env "$env" "$name" "$key"
      ;;
    *) key=${line#*=} ;;
  esac
  # The key goes in on stdin. systemd-run and not runuser, which would stay in this shell's folder: the service's user may not be able to open it.
  address=$(printf '%s' "$key" | systemd-run --quiet --wait --pipe --collect -p "User=closari-$env" -p WorkingDirectory="$REPO" \
    "$BUN" run "$REPO/apps/keeper/scripts/address-of.ts") ||
    die "$name in $env.env is not a private key"
  say "  $who: $address"
}
step "The gas keys of the keeper and the relayer; these addresses need ETH on Base"
gas_key keeper KEEPER_PRIVATE_KEY "keeper "
gas_key api RELAYER_PRIVATE_KEY "relayer"

step "The deployment's addresses"
if [ -s "$DEPLOYED" ]; then
  for s in indexer api keeper; do set_env "$s" FACTORY_ADDRESS "$(deployed_factory)"; done
  for s in indexer keeper; do set_env "$s" START_BLOCK "$(deployed_block)"; done
  say "  factory $(deployed_factory), block $(deployed_block)"
  # The contracts call a stock's view the token, so the keeper has to know it by that address. Compare the right column with Coinbase's
  # own list: only the address says that a token is Coinbase's.
  set_env keeper TOKENS "$(views_list)"
  say "  TOKENS in keeper.env, the views of the stocks, each with Coinbase's token behind it:"
  core_stocks | while read -r ticker token view; do
    if [ "$view" != null ]; then printf '    %-6s view %s   token %s\n' "$ticker" "$view" "$token"; fi
  done
else
  say "  $DEPLOYED does not exist yet: run this again after the mainnet deploy"
fi

step "Migrations, as the indexer's user"
run systemd-run --quiet --wait --pipe --collect -p User=closari-indexer -p EnvironmentFile="$ENVS/indexer.env" \
  -p WorkingDirectory="$REPO" "$BUN" run packages/db/scripts/migrate.ts

step "The backup and the country map: folders, settings and units; the timers start by hand (infra/README.md)"
run install -d -m 700 "$ENVS/backup"
# allow-fetch.sh has given an existing one its own rights.
[ -d /var/backups/closari ] || run install -d -m 700 /var/backups/closari
run install -d -m 755 /var/lib/closari-backup
if [ -e "$ENVS/backup.env" ]; then
  say "  $ENVS/backup.env exists"
else
  run install -m 600 "$REPO/infra/backup/backup.env.example" "$ENVS/backup.env"
fi
for u in closari-backup@.service closari-backup-nightly.timer closari-backup-weekly.timer; do
  run install -m 644 "$REPO/infra/backup/$u" /etc/systemd/system/
done
for u in closari-country.service closari-country.timer; do
  run install -m 644 "$HERE/country/$u" /etc/systemd/system/
done
run systemctl daemon-reload

step "nginx's files and the site for mainnet; nothing serves them until the switch"
run install -D -m 644 "$HERE/nginx-limits.conf" "$LIMITS"
run install -m 644 "$HERE/nginx-locations.conf" "$NGX/mainnet/locations.conf"
if [ "$DRY" = 1 ] || [ -e "$DEPLOYED" ]; then
  run rm -rf "$WEB.new"
  run cp -r "$REPO/apps/site/dist" "$WEB.new"
  run rm -rf "$WEB.old"
  if [ "$DRY" = 1 ] || [ -d "$WEB" ]; then run mv "$WEB" "$WEB.old"; fi
  run mv "$WEB.new" "$WEB"
  run install -m 644 "$REPO/apps/site/dist/security-headers.conf" "$NGX/mainnet/headers.conf"
  run ln -sfn "$WEB" "$NGX/mainnet/site"
else
  say "  no contracts yet: the site comes when this runs again after the deploy"
fi

# A host that was prepared for the old chain keeps its settings, and they are the operator's to change.
if [ "$DRY" = 0 ]; then
  for s in "${SERVICES[@]}"; do
    old=$(old_nodes "$s")
    if [ -n "$old" ]; then say "CHANGE in $ENVS/$s.env, a node of Robinhood Chain where one of Base belongs: $old"; fi
  done
fi

step "Done"
say "What is left is in infra/runbook-host.md. switch-to-mainnet.sh --dry-run names everything that is still missing."
