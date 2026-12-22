#!/usr/bin/env bash
# Prepares the shared host for mainnet beside the running devnet: the user closari, the folders, a database container of its
# own, one env file per service, the migrations, and nginx's files for the switch. It starts no Closari service and serves
# nothing. Running it again is safe: it keeps every password, env file and database that exists.
#
#   sudo infra/shared-host/production/prepare-mainnet.sh --dry-run    what it would do; changes nothing
#   sudo infra/shared-host/production/prepare-mainnet.sh
#
# Before it: the checkout of the release in /opt/closari-mainnet/repo, with its dependencies and the site build for chain
# 4663, and Bun in /opt/closari-mainnet/bin/bun (infra/README.md, "Mainnet on the shared host").
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=infra/shared-host/production/lib.sh
. "$HERE/lib.sh"
parse_args "$@"
need_root
PG_IMAGE=timescale/timescaledb:2.32.3-pg16@sha256:753531ae62fe50d3c9c0820b495521fac46652da6b6f21de634ab081114a8f7b
ROLES=$REPO/infra/postgres-init/10-roles.sh
PASSWORDS=$ENVS/postgres # root only: the services get theirs in DATABASE_URL

# It takes the place of the site that is served, so half a build, or one for other contracts, must not pass.
site_built() {
  local dist=$REPO/apps/site/dist
  [ -s "$dist/security-headers.conf" ] && [ -s "$dist/index.html" ] && [ -d "$dist/assets" ] || return 1
  [ ! -e "$DEPLOYED" ] || { [ -n "$(deployed_factory)" ] && grep -rqi --include='*.js' "$(deployed_factory)" "$dist/assets"; }
}
step "What must hold"
need "the checkout $REPO" test -d "$REPO/.git"
need "the dependencies are installed" test -d "$REPO/node_modules"
need "$BUN" test -x "$BUN"
need "the site build in $REPO/apps/site/dist" site_built
need "$ROLES" test -s "$ROLES"
need "Docker" docker info
if [ ${#PROBLEMS[@]} -gt 0 ] && [ "$DRY" = 0 ]; then die "nothing was changed"; fi

step "The user closari: no login, no home, no extra group"
if id closari >/dev/null 2>&1; then
  say "  exists"
else
  run useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin closari
fi

step "Folders"
run install -d -m 755 "$MAIN" "$NGX" "$NGX/mainnet" "$(dirname "$WEB")"
run install -d -m 750 -o root -g closari "$ENVS"
run install -d -m 700 "$PASSWORDS"
run chown -R root:root "$REPO" "$MAIN/bin"
run chmod -R go-w "$REPO" "$MAIN/bin"

# An env file from its section of production.env.example ("# ===== <name>.env").
section() { awk -v want="# ===== $1.env" '/^# =====/ { on = ($0 == want) } on' "$HERE/production.env.example"; }
# Replaces or appends KEY=value. The value passes through shell builtins only, never through an argument list that other
# users of the host could read.
set_env() {
  local f=$ENVS/$1.env t
  if [ "$DRY" = 1 ]; then say "  would set $2 in $f"; return 0; fi
  t=$(umask 077 && mktemp "$f.XXXXXX")
  # 1: no other line, which is fine. Anything else is a file that could not be read, and must not be replaced.
  { grep -v "^$2=" "$f" || [ $? = 1 ]; printf '%s=%s\n' "$2" "$3"; } >"$t"
  chown root:closari "$t"
  chmod 640 "$t"
  mv "$t" "$f"
}

step "Env files, root:closari 640; one that exists is kept"
for s in "${SERVICES[@]}"; do
  if [ -e "$ENVS/$s.env" ]; then say "  $ENVS/$s.env exists"; continue; fi
  if [ "$DRY" = 1 ]; then say "  would write $ENVS/$s.env from production.env.example"; continue; fi
  (umask 077 && section "$s" >"$ENVS/$s.env")
  chown root:closari "$ENVS/$s.env"
  chmod 640 "$ENVS/$s.env"
  say "  $ENVS/$s.env"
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
  # -h 127.0.0.1: the image's temporary start-up server listens on a socket only.
  ready=0
  for _ in $(seq 90); do
    if docker exec "$PG_MAINNET" pg_isready -h 127.0.0.1 -U postgres -d closari >/dev/null 2>&1; then ready=1; break; fi
    sleep 1
  done
  [ "$ready" = 1 ] || die "$PG_MAINNET did not become ready (docker logs $PG_MAINNET)"
  # The passwords reach psql through the environment: never an argument, never the SQL's text, which Postgres would log.
  INDEXER_DB_PASSWORD=$(cat "$PASSWORDS/indexer") API_DB_PASSWORD=$(cat "$PASSWORDS/api") \
    docker exec -i -e INDEXER_DB_PASSWORD -e API_DB_PASSWORD -e POSTGRES_USER=postgres -e POSTGRES_DB=closari \
    "$PG_MAINNET" sh -s <"$ROLES" >/dev/null
fi
for s in indexer api; do
  set_env "$s" DATABASE_URL "postgres://closari_$s:$(cat "$PASSWORDS/$s" 2>/dev/null || true)@127.0.0.1:$PG_PORT/closari"
done

step "The deployment's addresses"
if [ -s "$DEPLOYED" ]; then
  for s in indexer api keeper; do set_env "$s" FACTORY_ADDRESS "$(deployed_factory)"; done
  for s in indexer keeper; do set_env "$s" START_BLOCK "$(deployed_block)"; done
  say "  factory $(deployed_factory), block $(deployed_block)"
else
  say "  $DEPLOYED does not exist yet: run this again after the mainnet deploy"
fi

step "Migrations, as the user closari"
run systemd-run --quiet --wait --pipe --collect -p User=closari -p EnvironmentFile="$ENVS/indexer.env" \
  -p WorkingDirectory="$REPO" "$BUN" run packages/db/scripts/migrate.ts

step "The backup: folders, settings and units; the timers start by hand (infra/README.md, \"Backups\")"
run install -d -m 700 /var/backups/closari "$ENVS/backup"
run install -d -m 755 /var/lib/closari-backup
if [ -e "$ENVS/backup.env" ]; then
  say "  $ENVS/backup.env exists"
else
  run install -m 600 "$REPO/infra/backup/backup.env.example" "$ENVS/backup.env"
fi
for u in closari-backup@.service closari-backup-nightly.timer closari-backup-weekly.timer; do
  run install -m 644 "$REPO/infra/backup/$u" /etc/systemd/system/
done
run systemctl daemon-reload

step "The site and nginx's files for mainnet; nothing serves them until the switch"
run rm -rf "$WEB.new"
run cp -r "$REPO/apps/site/dist" "$WEB.new"
run rm -rf "$WEB.old"
if [ "$DRY" = 1 ] || [ -d "$WEB" ]; then run mv "$WEB" "$WEB.old"; fi
run mv "$WEB.new" "$WEB"
run install -m 644 "$HERE/nginx-locations.conf" "$NGX/mainnet/locations.conf"
run install -m 644 "$REPO/apps/site/dist/security-headers.conf" "$NGX/mainnet/headers.conf"
run ln -sfn "$WEB" "$NGX/mainnet/site"

step "Done"
say "Fill in the empty keys of $ENVS/*.env (never in a command's arguments), set up the backup and let both kinds run once"
say "(infra/README.md, \"Backups\"). Then switch-to-mainnet.sh --dry-run says what is still missing."
