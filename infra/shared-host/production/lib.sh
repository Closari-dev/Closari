# shellcheck shell=bash
# The names below are for the scripts that read this file.
# shellcheck disable=SC2034
# Shared by prepare-mainnet.sh, switch-to-mainnet.sh, switch-to-devnet.sh and on-base.sh. The host also serves other projects:
# nothing here touches a unit or a container whose name does not start with "closari-", and no vhost is edited.

MAIN=/opt/closari-mainnet      # root-owned: the checkout, Bun, the database's files
REPO=$MAIN/repo
BUN=$MAIN/bin/bun
ENVS=/etc/closari              # one env file per service: root's alone; systemd reads them before it changes to the user
NGX=/etc/nginx/closari         # devnet/ and mainnet/, and "active", a link to one of them, which the vhost includes
WEB=/var/www/closari-mainnet   # the live site build for Base
LIMITS=/etc/nginx/conf.d/closari-mainnet-limits.conf # the zones of mainnet's locations: they belong into the http context
STATE=/var/lib/closari-switch  # which devnet units ran before the switch
CHAIN=8453                     # Base
DEPLOYED=$REPO/contracts/deployments/$CHAIN.json
# Until 25 December 2026 mainnet was to be Robinhood Chain. Nothing was deployed there, so a record of it is a mistake.
OLD_DEPLOYED=$REPO/contracts/deployments/4663.json
PG_DEVNET=closari-postgres
PG_MAINNET=closari-mainnet-postgres
PG_PORT=18633
API=http://127.0.0.1:18620

# In the order in which they stop; they start in the opposite one: the chain, its index and API, the price mirror, and only then
# the keeper, which settles on the mirror's prices. The public gateway is the last one up.
DEVNET_UNITS=(closari-testnet closari-mcp closari-keeper closari-price-mirror closari-api closari-indexer closari-devnet)
MAINNET_UNITS=(closari-mainnet-keeper closari-mainnet-mcp closari-mainnet-api closari-mainnet-indexer)
SERVICES=(indexer api mcp keeper)
# Each service runs as a user of its own, closari-<service>: one that is broken into cannot read another one's keys from /proc.

DRY=0
PROBLEMS=()

say() { printf '%s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
die() { printf 'STOP: %s\n' "$*" >&2; exit 1; }

# Runs a command, or only shows it in a dry run.
run() {
  if [ "$DRY" = 1 ]; then printf '  would run: %s\n' "$*"; return 0; fi
  printf '  %s\n' "$*"
  "$@"
}

# need <what must hold> <command...>: collects what does not hold, so that one run names everything.
need() {
  local what=$1
  shift
  if "$@" >/dev/null 2>&1; then say "  ok       $what"; else say "  MISSING  $what"; PROBLEMS+=("$what"); fi
}

parse_args() {
  local a
  for a in "$@"; do
    case $a in
      --dry-run) DRY=1 ;;
      *) die "usage: $(basename "$0") [--dry-run]" ;;
    esac
  done
}

need_root() { [ "$DRY" = 1 ] || [ "$(id -u)" = 0 ] || die "run this as root (sudo)"; }

# The operator types what is about to happen; anything else stops before the first change.
confirm() {
  local want=$1 got
  if [ "$DRY" = 1 ]; then say "  would ask the operator to type: $want"; return 0; fi
  read -r -p "Type \"$want\" to go on: " got || got=
  [ "$got" = "$want" ] || die "not confirmed; nothing was changed"
}

ours() { case $1 in closari-*) ;; *) die "refusing to touch $1: not one of Closari's" ;; esac; }

# What systemd says about a unit: absent, stopped (neither running nor started at boot), enabled or running. It fails when
# systemd says nothing or something else. Below, only an explicit answer counts: silence is never taken for "no such unit" or
# "not running", because what follows starts one network beside the other.
unit_state() {
  local all
  all=$(systemctl show -p LoadState -p ActiveState -p UnitFileState "$1.service" 2>/dev/null) || return 1
  case $all in *LoadState=not-found*) say absent; return 0 ;; esac
  case $all in
    *ActiveState=inactive* | *ActiveState=failed*) ;;
    *ActiveState=active* | *ActiveState=activating* | *ActiveState=deactivating* | *ActiveState=reloading*) say running; return 0 ;;
    *) return 1 ;;
  esac
  case $all in
    *UnitFileState=enabled*) say enabled ;;
    *UnitFileState=disabled* | *UnitFileState=static*) say stopped ;;
    *) return 1 ;;
  esac
}
unit_exists() {
  local s
  s=$(unit_state "$1") || die "systemd does not say whether $1 exists"
  [ "$s" != absent ]
}
unit_runs() {
  local s
  s=$(unit_state "$1") || die "systemd does not say whether $1 runs"
  [ "$s" = running ]
}
stop_unit() { ours "$1"; run systemctl disable --now "$1"; }
start_unit() { ours "$1"; run systemctl enable --now "$1"; }

# proved_down <prefix of the units that come> <units that go...>: proof that a network is down before the other one starts. Its
# units are gone or stopped for good, and nobody holds the ports that both use, except the coming services themselves, which
# run already when a switch is repeated. An API that is still up there would pass for the new one.
proved_down() {
  local next=$1 u s port held
  shift
  if [ "$DRY" = 1 ]; then say "  would prove that they are down and that the ports 18620 and 18640 are free"; return 0; fi
  for u in "$@"; do
    s=$(unit_state "$u") || die "systemd does not say whether $u is down"
    case $s in absent | stopped) ;; *) die "$u is still $s" ;; esac
  done
  for port in 18620 18640; do
    if [ "$port" = 18620 ]; then u=$next-api; else u=$next-mcp; fi
    if unit_runs "$u"; then continue; fi
    held=$(ss -Hltn "sport = :$port") || die "ss does not say who listens on port $port"
    [ -z "$held" ] || die "somebody still listens on port $port"
  done
  say "  they are down, and nobody else holds the ports 18620 and 18640"
}

# Callers have asked "docker info" before: a container that inspect does not find then does not exist.
container_exists() { docker container inspect "$1" >/dev/null 2>&1; }
container_runs() {
  local r
  r=$(docker container inspect -f '{{.State.Running}}' "$1" 2>/dev/null) || die "Docker does not say whether $1 runs"
  case $r in true) return 0 ;; false) return 1 ;; *) die "Docker does not say whether $1 runs" ;; esac
}
# -h 127.0.0.1: the image's temporary start-up server listens on a socket only.
database_answers() {
  for _ in $(seq 90); do
    if docker exec "$1" pg_isready -h 127.0.0.1 -U postgres -d closari >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  return 1
}
# A container that was stopped by hand stays stopped after a reboot (--restart unless-stopped).
stop_container() { ours "$1"; if [ "$DRY" = 1 ] || container_exists "$1"; then run docker stop "$1"; fi; }
start_container() { ours "$1"; if [ "$DRY" = 1 ] || container_exists "$1"; then run docker start "$1"; fi; }

# "sed -n 1p" and not "head -n 1", here and elsewhere: head ends early, the command before it then ends with a broken pipe, and with
# pipefail that counts as a failure.
# The values of a deployment. JSON.stringify keeps the order of the keys: the deploy's own "block" is the earliest one, and
# "factory" is an address (40 digits) in one place and a transaction (64) in the other.
deployed_factory() { grep -oE '"factory": *"0x[0-9a-fA-F]{40}"' "$DEPLOYED" | grep -oE '0x[0-9a-fA-F]{40}' | sed -n 1p; }
# launch:views writes one entry for each stock: "TICKER": "0x...". Closari's contracts, their events and the keeper call this address, the
# view, the token; Coinbase's own token stands behind it. Prints one "TICKER 0x..." a line.
deployed_views() {
  tr -d '\r\n' <"$DEPLOYED" | grep -oE '"views": *\{[^}]*\}' | grep -oE '"[A-Z][A-Z0-9.]*": *"0x[0-9a-fA-F]{40}"' | sed -E 's/"([^"]*)": *"([^"]*)"/\1 \2/'
}
deployed_block() { grep -oE '"block": *[0-9]+' "$DEPLOYED" | grep -oE '[0-9]+' | sed -n 1p; }

# A record of Base: its own word for the chain, and a factory in it.
record_of_base() { grep -qE '"chainId": *'"$CHAIN"'[,} ]*$|"chainId": *'"$CHAIN"'[,}]' "$DEPLOYED" 2>/dev/null && [ -n "$(deployed_factory)" ]; }
# Nothing must not equal nothing.
same_address() { [ -n "$1" ] && [ "${1,,}" = "${2,,}" ]; }
# The host's name in a node's address. What stands behind it is a provider's key. printf is a part of the shell: no other process sees it.
node_host() {
  local host=${1#*://}
  host=${host%%[/?#]*}
  printf '%s' "${host##*@}" | tr '[:upper:]' '[:lower:]'
}
# Whether it is a node of Robinhood Chain, by its host's name.
old_node() {
  case $(node_host "$1") in *robinhood* | *4663*) return 0 ;; esac
  return 1
}
# The settings of a service's file that hold a node of Robinhood Chain, by name.
old_nodes() {
  local name
  for name in RPC_URL RPC_URL_SECONDARY CLOSARI_RPC_URL; do
    if old_node "$(env_value "$1" "$name")"; then printf '%s ' "$name"; fi
  done
}
# base-rpc.publicnode.com refuses to say anything about a transaction that it does not know yet (measured on 25 December 2026), so nobody
# who sends one may ask it: the keeper sends through the node that TX_RPC names, the API through its only one.
answers_for_transactions() { [ -n "$1" ] && [ "$(node_host "$1")" != base-rpc.publicnode.com ]; }
keeper_sends_well() {
  case $(env_value keeper TX_RPC) in
    secondary) answers_for_transactions "$(env_value keeper RPC_URL_SECONDARY)" ;;
    "" | primary) answers_for_transactions "$(env_value keeper RPC_URL)" ;;
    *) return 1 ;;
  esac
}
api_sends_well() { [ "$(env_value api RELAY_ENABLED)" = false ] || answers_for_transactions "$(env_value api RPC_URL)"; }
# The stocks in packages/core/src/chain.ts, from which the site and the MCP server tell which stock a market is on:
# "TICKER <Coinbase's token> <view or null>" a line.
core_stocks() {
  tr -d '\r\n' <"$REPO/packages/core/src/chain.ts" |
    grep -oE 'ticker: "[A-Z0-9.]+", +symbol: "[A-Za-z0-9.]+", +token: +"0x[0-9a-fA-F]{40}", +view: +(null|"0x[0-9a-fA-F]{40}")' |
    sed -E 's/ticker: "([^"]*)".*token: +"([^"]*)".*view: +"?(null|0x[0-9a-fA-F]*)"?/\1 \2 \3/'
}
# Every stock of the record is in core's list with the same view, and core's list has no view that the record lacks.
views_agree() {
  local a b
  a=$(deployed_views | tr '[:upper:]' '[:lower:]' | sort) || return 1
  b=$(core_stocks | awk '$3 != "null" { print $1, $3 }' | tr '[:upper:]' '[:lower:]' | sort) || return 1
  [ -n "$a" ] && [ "$a" = "$b" ]
}
# The views in the order of the record, as TOKENS wants them.
views_list() { deployed_views | cut -d' ' -f2 | paste -sd, -; }
# The site's own check of a build for Base: right chain and coin, nothing of the old one or of the test network, and a view for every
# stock. It runs with no rights at all.
build_for_base() {
  local out
  [ -x "$BUN" ] && [ -s "$REPO/apps/site/dist/index.html" ] || return 1
  out=$(systemd-run --quiet --wait --pipe --collect -p DynamicUser=yes -p PrivateNetwork=yes -p WorkingDirectory="$REPO" \
    "$BUN" run apps/site/verification/bundle-check.mjs --mainnet) || return 1
  [[ $out != *"NOT READY"* ]]
}

# set_env <file> <KEY> <value>: replaces or appends KEY=value in /etc/closari/<file>.env, and keeps the file's owner and mode. The
# value passes through shell builtins only, never through an argument list that other users of the host could read.
set_env() {
  local f=$ENVS/$1.env t
  if [ "$DRY" = 1 ]; then say "  would set $2 in $f"; return 0; fi
  t=$(umask 077 && mktemp "$f.XXXXXX")
  # 1: no other line, which is fine. Anything else is a file that could not be read, and must not be replaced.
  { grep -v "^$2=" "$f" || [ $? = 1 ]; printf '%s=%s\n' "$2" "$3"; } >"$t"
  chown --reference="$f" "$t"
  chmod --reference="$f" "$t"
  mv "$t" "$f"
}
env_value() { sed -n "s/^$2=//p" "$ENVS/$1.env" | tail -n 1; }

# Points nginx at devnet or mainnet: the site, its headers and the /api/, /mcp and /testnet/ locations change together.
# When nginx refuses the result, the link goes back to where it was.
point_nginx() {
  local to=$1 was
  if [ "$DRY" = 1 ]; then say "  would point $NGX/active at $to, test the nginx configuration and reload it"; return 0; fi
  was=$(readlink "$NGX/active" || true)
  link_active "$to" || return 1
  if nginx -t && reload_nginx; then
    say "  $NGX/active -> $to"
    return 0
  fi
  if [ -n "$was" ]; then link_active "$was" || say "  $NGX/active could not be set back to $was" >&2; fi
  return 1
}
# The link is read again: moving it onto a folder of that name fails, and nginx would go on with the old files.
link_active() {
  ln -sfn "$1" "$NGX/active.new" || return 1
  mv -T "$NGX/active.new" "$NGX/active" || return 1
  [ "$(readlink "$NGX/active")" = "$1" ]
}

# The workers of nginx that take connections. One that was told to stop has "is shutting down" behind its name.
nginx_workers() {
  local master
  master=$(systemctl show -p MainPID --value nginx) || return 1
  [[ $master =~ ^[1-9][0-9]*$ ]] || return 1
  ps -o pid=,args= --ppid "$master" | awk 'NF == 4 && $2 " " $3 " " $4 == "nginx: worker process" { print $1 }' | sort
}
# "systemctl reload" comes back before nginx has changed over: for a moment the old workers still answer, from the old
# configuration. This waits until none of them takes connections any more.
reload_nginx() {
  local old now
  old=$(nginx_workers) || return 1
  systemctl reload nginx || return 1
  for _ in $(seq 40); do
    sleep 0.25
    now=$(nginx_workers) || continue
    if [ -n "$now" ] && [ -z "$(comm -12 <(printf '%s\n' "$old") <(printf '%s\n' "$now"))" ]; then return 0; fi
  done
  say "  nginx did not change over to the new configuration within 10 s" >&2
  return 1
}

# wait_api <chain id> <tries>: waits until the API on this host answers for that chain and its indexer has a cursor. The chain
# id matters: both networks use the same port.
wait_api() {
  local chain=$1 tries=$2 body
  if [ "$DRY" = 1 ]; then say "  would wait for $API/v1/status to show an indexed block of chain $chain"; return 0; fi
  for _ in $(seq "$tries"); do
    body=$(curl -fsS -m 5 "$API/v1/status" 2>/dev/null || true)
    if [[ $body =~ \"chainId\":\ *${chain}[,}] ]] && [[ $body =~ \"cursor\":\ *[0-9]+ ]]; then
      say "  the API answers for chain $chain and the indexer has a cursor"
      return 0
    fi
    sleep 5
  done
  return 1
}
