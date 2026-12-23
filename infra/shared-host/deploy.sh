#!/usr/bin/env bash
# Deploys Closari on a shared host whose ports 80/443 already belong to the system nginx:
#   1. pinned toolchain (Bun from .bun-version must already be installed; Foundry is installed into $BASE),
#   2. build (site + contracts),
#   3. publish the site to $WEB and install the nginx vhost (+ certbot TLS on first install),
#   4. run the loopback-only anvil devnet as a systemd service and deploy the contracts to it once.
# Usage, from the repository checkout on the host, as a user with sudo:
#   infra/shared-host/deploy.sh <domain>
#   REDEPLOY=1 infra/shared-host/deploy.sh <domain>   # wipe the devnet chain state, then deploy the contracts again
#   WITH_M5A=1 infra/shared-host/deploy.sh <domain>   # also: loopback Postgres, roles, env files, migrations (M5a)
#   CLOSARI_LOCAL_PROFILE=launch ... REDEPLOY=1 ...      # the devnet with the launch settings (DeployLocal.s.sol)
# CLOSARI_LOCAL_TOKENS, CLOSARI_LOCAL_PRICE8_<T> and CLOSARI_LOCAL_PROFILE reach DeployLocal through the environment.
# Re-running is safe: it rebuilds and republishes, and leaves an existing vhost and devnet deployment in place.
# anvil persists its chain in $STATE/state.json, so after a contract change the deployer nonce is already above 0
# and a plain re-run skips the deploy: REDEPLOY=1 resets the devnet and deploys the current contracts.
set -euo pipefail

DOMAIN=${1:?usage: infra/shared-host/deploy.sh <domain>}
REPO=$(cd "$(dirname "$0")/../.." && pwd)
BASE=${CLOSARI_BASE:-/opt/closari}
WEB=${CLOSARI_WEB:-/var/www/closari}
PORT=${CLOSARI_DEVNET_PORT:-18545}
FOUNDRY_VERSION=v1.8.1
FOUNDRY_BIN=$BASE/toolchain/foundry/bin
STATE=$BASE/devnet
DEPLOYER=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266 # anvil test account 0 (public key)
REDEPLOY=${REDEPLOY:-0}
WITH_M5A=${WITH_M5A:-0}
PG_PORT=${CLOSARI_PG_PORT:-18632}
PG_IMAGE=timescale/timescaledb:2.32.3-pg16@sha256:753531ae62fe50d3c9c0820b495521fac46652da6b6f21de634ab081114a8f7b
PERMIT2=0x000000000022D473030F116dDEE9F6B43aC78BA3
RELAYER_KEY_DEVNET=0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356 # anvil test account 7 (public)
export PATH=$FOUNDRY_BIN:$HOME/.bun/bin:$PATH

# DeployLocal refuses a profile that it does not know, but only after the reset: it is checked here, before anything changes.
case ${CLOSARI_LOCAL_PROFILE:-} in
  "" | launch) ;;
  *) echo "CLOSARI_LOCAL_PROFILE=$CLOSARI_LOCAL_PROFILE is not a profile: launch, or leave it out. Nothing was changed."; exit 1 ;;
esac

# Mainnet and the devnet use the same ports and the same memory: this script starts the devnet, so it goes on only when systemd
# says of each mainnet unit that it does not exist, or neither runs nor starts at boot. No answer is not a yes.
for u in closari-mainnet-indexer closari-mainnet-api closari-mainnet-mcp closari-mainnet-keeper; do
  st=$(systemctl show -p LoadState -p ActiveState -p UnitFileState "$u.service" 2>/dev/null | tr '\n' ' ') || st=
  case $st in
    *LoadState=not-found*) ;;
    *ActiveState=inactive*UnitFileState=disabled* | *ActiveState=failed*UnitFileState=disabled*) ;;
    *)
      echo "$u is set up on this host, which serves mainnet, or systemd does not say: nothing was changed."
      echo "The way back to the devnet is infra/shared-host/production/switch-to-devnet.sh."
      exit 1
      ;;
  esac
done

if [ "$REDEPLOY" = "1" ]; then
  for u in closari-indexer closari-api closari-testnet closari-price-mirror; do
    st=$(systemctl show -p ActiveState --value "$u" 2>/dev/null) || st="in an unknown state"
    case $st in
      inactive | failed) ;;
      *)
        echo "REDEPLOY=1 resets the devnet chain, and $u is ${st:-in an unknown state} against it. Stop the units that use it first:"
        echo "  sudo systemctl stop closari-testnet closari-price-mirror closari-indexer closari-api"
        echo "then run this again, and start them once it has finished."
        exit 1
        ;;
    esac
  done
fi

# The site is copied with --delete, which empties what it is pointed at: only a folder below the root that does not exist, is
# empty, or holds a Closari site already.
web_is_ours() {
  local inside
  case $WEB in *..* | *//* | */) return 1 ;; /?*/?*) ;; *) return 1 ;; esac
  [ -e "$WEB" ] || return 0
  inside=$(ls -A "$WEB") || return 1
  [ -z "$inside" ] || grep -qi closari "$WEB/index.html"
}
web_is_ours || { echo "$WEB holds something else than a Closari site: nothing was changed"; exit 1; }

# Docker is checked before anything is changed, so a host without Docker access never gets a wiped devnet.
if [ "$WITH_M5A" = "1" ]; then
  command -v docker >/dev/null 2>&1 || { echo "WITH_M5A=1 needs Docker: docker is not installed"; exit 1; }
  docker info >/dev/null 2>&1 || { echo "WITH_M5A=1 needs Docker access: the deploy user ($(id -un)) must be in the docker group and the daemon running"; exit 1; }
fi

log() { printf '\n== %s\n' "$*"; }
wait_rpc() {
  for _ in $(seq 30); do cast block-number --rpc-url "$1" >/dev/null 2>&1 && break; sleep 1; done
  cast block-number --rpc-url "$1" >/dev/null
}

log "toolchain"
want_bun=$(cat "$REPO/.bun-version")
[ "$(bun --version)" = "$want_bun" ] || { echo "Bun $want_bun is required (found $(bun --version))"; exit 1; }
if [[ $("$FOUNDRY_BIN/forge" --version 2>/dev/null) != *"${FOUNDRY_VERSION#v}"* ]]; then
  mkdir -p "$FOUNDRY_BIN"
  curl -fsSL "https://github.com/foundry-rs/foundry/releases/download/$FOUNDRY_VERSION/foundry_${FOUNDRY_VERSION}_linux_amd64.tar.gz" |
    tar -xz -C "$FOUNDRY_BIN" forge cast anvil
fi
forge --version | sed -n 1p

# DeployLocal lists a day and reverts when there is none, from an hour before a session until its close. A reset at
# such a time would leave an empty chain, so this is checked here, before the build, and again before the reset.
check_listable_day() {
  local day
  day=$(bun run "$REPO/infra/shared-host/listable-day.ts") || { echo "REDEPLOY=1 stopped; the devnet chain was not reset."; exit 1; }
  echo "the deploy can list $day"
}
if [ "$REDEPLOY" = "1" ]; then check_listable_day; fi

log "build"
cd "$REPO"
git submodule update --init --recursive
bun install --frozen-lockfile --ignore-scripts
bun run site:build
(cd contracts && forge build)

log "site -> $WEB"
sudo install -d -m 755 "$WEB"
sudo rsync -a --delete "$REPO/apps/site/dist/" "$WEB/"

SITE=/etc/nginx/sites-available/closari
if [ -e "$SITE" ]; then
  echo "vhost $SITE exists (certbot-managed); left unchanged"
else
  log "nginx vhost for $DOMAIN"
  sed -e "s|__DOMAIN__|$DOMAIN|g" -e "s|__WEB__|$WEB|g" "$REPO/infra/shared-host/nginx-closari.conf" | sudo tee "$SITE" >/dev/null
  sudo ln -s "$SITE" /etc/nginx/sites-enabled/closari
  if ! sudo nginx -t; then
    sudo rm -f /etc/nginx/sites-enabled/closari "$SITE"
    echo "nginx -t failed; vhost removed"; exit 1
  fi
  sudo systemctl reload nginx
  sudo certbot --nginx -d "$DOMAIN" --non-interactive --redirect
fi

log "devnet on 127.0.0.1:$PORT"
install -d -m 700 "$STATE"
sed -e "s|__USER__|$(id -un)|g" -e "s|__ANVIL__|$FOUNDRY_BIN/anvil|g" -e "s|__PORT__|$PORT|g" -e "s|__STATE__|$STATE|g" \
  "$REPO/infra/shared-host/closari-devnet.service" | sudo tee /etc/systemd/system/closari-devnet.service >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable --now closari-devnet
RPC=http://127.0.0.1:$PORT
wait_rpc "$RPC"

if [ "$REDEPLOY" = "1" ]; then
  log "REDEPLOY=1: reset the devnet chain state"
  check_listable_day
  sudo systemctl stop closari-devnet
  rm -f "$STATE/state.json"
  sudo systemctl start closari-devnet
  wait_rpc "$RPC"
fi

if [ "$(cast nonce "$DEPLOYER" --rpc-url "$RPC")" = "0" ]; then
  echo "profile: ${CLOSARI_LOCAL_PROFILE:-none}, stocks: ${CLOSARI_LOCAL_TOKENS:-NVDA}"
  log "deploy contracts (DeployLocal: real market, oracle, pool, router, token and staking; mock Chainlink feeds and stock token)"
  # The devnet mines a block every 5 s (closari-devnet.service). DeployLocal sends a long run of transactions that it
  # simulated at one block time (mock rounds stamped with that time, the listable day, the listing's reference): mine on
  # demand while deploying so each lands at once, then restore the 5 s interval.
  cast rpc evm_setIntervalMining 0 --rpc-url "$RPC" >/dev/null
  cast rpc evm_setAutomine true --rpc-url "$RPC" >/dev/null
  deployed=0
  (cd contracts && CLOSARI_LOCAL_DEPLOY=true forge script script/DeployLocal.s.sol --rpc-url "$RPC" --broadcast --sender "$DEPLOYER" --private-key 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80) |
    tee "$STATE/deploy.log" && deployed=1
  cast rpc evm_setIntervalMining 5 --rpc-url "$RPC" >/dev/null
  [ "$deployed" = "1" ] || { echo "DeployLocal failed; see $STATE/deploy.log"; exit 1; }
else
  echo "devnet already deployed (deployer nonce > 0); see $STATE/deploy.log. REDEPLOY=1 resets it and deploys again."
fi

# setenv <file> <KEY> <value>: replace or append KEY=value. The value only ever passes through shell builtins
# (never an external command's argument list), and the file is rewritten through a mode-600 temporary file.
setenv() {
  local t
  t=$(umask 077 && mktemp "$1.XXXXXX")
  { grep -v "^$2=" "$1" || [ $? = 1 ]; printf '%s=%s\n' "$2" "$3"; } >"$t"
  chmod 600 "$t"
  mv "$t" "$1"
}

# url_part <file>: the password in the file, percent-encoded for its place in a URL.
url_part() {
  bun -e 'process.stdout.write(encodeURIComponent((await Bun.stdin.text()).replace(/\n+$/, "")))' <"$1"
}

if [ "$WITH_M5A" = "1" ]; then
  log "M5a: Permit2 code on the devnet (D52)"
  cast rpc anvil_setCode "$PERMIT2" "0x$(tr -d '\n' <"$REPO/contracts/test/fixtures/permit2.runtime.hex" | sed 's/^0x//')" --rpc-url "$RPC" >/dev/null

  log "M5a: Postgres 16 + TimescaleDB on 127.0.0.1:$PG_PORT"
  M5A=$BASE/m5a
  install -d -m 700 "$M5A"
  for f in postgres indexer api; do
    [ -f "$M5A/$f.password" ] || (umask 077 && openssl rand -hex 24 >"$M5A/$f.password")
    chmod 600 "$M5A/$f.password"
  done
  if ! docker container inspect closari-postgres >/dev/null 2>&1; then
    # The superuser password is read from a bind-mounted file (the image's entrypoint reads it as root), so no secret
    # appears in the container's or this script's argument list.
    docker run -d --name closari-postgres --restart unless-stopped -p "127.0.0.1:$PG_PORT:5432" \
      --memory 512m --memory-swap 512m \
      -e POSTGRES_PASSWORD_FILE=/run/secrets/postgres_password -e POSTGRES_DB=closari -e TIMESCALEDB_TELEMETRY=off \
      -v "$M5A/postgres.password:/run/secrets/postgres_password:ro" \
      -v "$M5A/pgdata:/var/lib/postgresql/data" "$PG_IMAGE" postgres \
      -c shared_buffers=128MB -c work_mem=4MB -c max_connections=30 -c max_worker_processes=8 \
      -c timescaledb.max_background_workers=2 -c timescaledb.enable_job_execution_logging=off -c timescaledb.telemetry_level=off
  elif [ "$(docker inspect -f '{{.State.Running}}' closari-postgres)" != "true" ]; then
    echo "closari-postgres exists but is stopped; starting it"
    docker start closari-postgres >/dev/null
  fi
  # -h 127.0.0.1: the image's temporary init server listens on a socket only, so only the real server answers.
  ready=0
  for _ in $(seq 90); do
    if docker exec closari-postgres pg_isready -h 127.0.0.1 -U postgres -d closari >/dev/null 2>&1; then ready=1; break; fi
    sleep 1
  done
  [ "$ready" = "1" ] || { echo "closari-postgres did not become ready (docker logs closari-postgres)"; exit 1; }
  # The passwords reach psql through the environment: never an argument, never the SQL's text (10-roles.sh).
  INDEXER_DB_PASSWORD=$(cat "$M5A/indexer.password") API_DB_PASSWORD=$(cat "$M5A/api.password") \
    docker exec -i -e INDEXER_DB_PASSWORD -e API_DB_PASSWORD -e POSTGRES_USER=postgres -e POSTGRES_DB=closari \
    closari-postgres sh -s <"$REPO/infra/postgres-init/10-roles.sh" >/dev/null

  log "M5a: env files (mode 600, outside the repository)"
  FACTORY=$(grep -oE 'factory +0x[0-9a-fA-F]{40}' "$STATE/deploy.log" 2>/dev/null | awk '{print $2}' | tail -1 || true)
  [ -n "$FACTORY" ] || { echo "no 'factory 0x...' line in $STATE/deploy.log: deploy the contracts first (REDEPLOY=1 resets the devnet and deploys again)"; exit 1; }
  START=$(bun run "$REPO/infra/shared-host/start-block.ts" "$REPO/contracts/broadcast/DeployLocal.s.sol/31337/run-latest.json")
  for svc in indexer api; do
    f=$BASE/$svc.env
    [ -f "$f" ] || install -m 600 "$REPO/infra/shared-host/$svc.env.example" "$f"
    chmod 600 "$f"
    setenv "$f" DATABASE_URL "postgres://closari_$svc:$(url_part "$M5A/$svc.password")@127.0.0.1:$PG_PORT/closari"
    setenv "$f" FACTORY_ADDRESS "$FACTORY"
  done
  setenv "$BASE/indexer.env" START_BLOCK "$START"
  # The env files of the public gateway and the price mirror are made by hand (infra/README.md); existing ones get the
  # new factory.
  for svc in testnet mirror; do
    if [ -f "$BASE/$svc.env" ]; then setenv "$BASE/$svc.env" FACTORY_ADDRESS "$FACTORY"; fi
  done
  grep -q '^RELAYER_PRIVATE_KEY=0x' "$BASE/api.env" || setenv "$BASE/api.env" RELAYER_PRIVATE_KEY "$RELAYER_KEY_DEVNET"

  log "M5a: migrations"
  # They can take rights away that an older API still uses. So the API stops before them, then the indexer, and what ran starts again in
  # the opposite order.
  ran=()
  for u in closari-api closari-indexer; do
    st=$(systemctl show -p ActiveState --value "$u") || st=
    case $st in
      inactive | failed) ;;
      *)
        sudo systemctl stop "$u"
        ran=("$u" ${ran[@]+"${ran[@]}"})
        ;;
    esac
  done
  "$REPO/infra/shared-host/with-env.sh" "$BASE/indexer.env" bun run db:migrate || {
    echo "The migrations failed; ${ran[*]:-nothing} is stopped. Correct the cause and run this again, or start it by hand."
    exit 1
  }
  if [ "$REDEPLOY" = "1" ]; then
    log "M5a: REDEPLOY=1: reset the indexer's chain tables for the new deployment"
    "$REPO/infra/shared-host/with-env.sh" "$BASE/indexer.env" bun run indexer -- --reset
  fi
  for u in ${ran[@]+"${ran[@]}"}; do sudo systemctl start "$u"; done
  echo "M5a files ready: $BASE/indexer.env, $BASE/api.env; install the units by hand (infra/README.md, \"Indexer and API\")"
fi

log "done: https://$DOMAIN  devnet $RPC"
