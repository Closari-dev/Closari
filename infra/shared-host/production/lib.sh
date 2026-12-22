# shellcheck shell=bash
# The names below are for the scripts that read this file.
# shellcheck disable=SC2034
# Shared by prepare-mainnet.sh, switch-to-mainnet.sh and switch-to-devnet.sh. The host also serves other projects:
# nothing here touches a unit or a container whose name does not start with "closari-", and no vhost is edited.

MAIN=/opt/closari-mainnet      # root-owned: the checkout, Bun, the database's files
REPO=$MAIN/repo
BUN=$MAIN/bin/bun
ENVS=/etc/closari              # one env file per service: root:closari 640
NGX=/etc/nginx/closari         # devnet/ and mainnet/, and "active", a link to one of them, which the vhost includes
WEB=/var/www/closari-mainnet   # the live site build for chain 4663
STATE=/var/lib/closari-switch  # which devnet units ran before the switch
DEPLOYED=$REPO/contracts/deployments/4663.json
PG_DEVNET=closari-postgres
PG_MAINNET=closari-mainnet-postgres
PG_PORT=18633
API=http://127.0.0.1:18620

# In the order in which they stop; they start in the opposite one.
DEVNET_UNITS=(closari-testnet closari-price-mirror closari-mcp closari-keeper closari-api closari-indexer closari-devnet)
MAINNET_UNITS=(closari-mainnet-keeper closari-mainnet-mcp closari-mainnet-api closari-mainnet-indexer)
SERVICES=(indexer api mcp keeper)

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
# A container that was stopped by hand stays stopped after a reboot (--restart unless-stopped).
stop_container() { ours "$1"; if [ "$DRY" = 1 ] || container_exists "$1"; then run docker stop "$1"; fi; }
start_container() { ours "$1"; if [ "$DRY" = 1 ] || container_exists "$1"; then run docker start "$1"; fi; }

# The values of a deployment. JSON.stringify keeps the order of the keys: the deploy's own "block" is the earliest one, and
# "factory" is an address (40 digits) in one place and a transaction (64) in the other.
deployed_factory() { grep -oE '"factory": *"0x[0-9a-fA-F]{40}"' "$DEPLOYED" | grep -oE '0x[0-9a-fA-F]{40}' | head -n 1; }
deployed_block() { grep -oE '"block": *[0-9]+' "$DEPLOYED" | grep -oE '[0-9]+' | head -n 1; }

env_value() { sed -n "s/^$2=//p" "$ENVS/$1.env" | tail -n 1; }

# Points nginx at devnet or mainnet: the site, its headers and the /api/, /mcp and /testnet/ locations change together.
# When nginx refuses the result, the link goes back to where it was.
point_nginx() {
  local to=$1 was
  if [ "$DRY" = 1 ]; then say "  would point $NGX/active at $to, test the nginx configuration and reload it"; return 0; fi
  was=$(readlink "$NGX/active" || true)
  link_active "$to" || return 1
  if nginx -t && systemctl reload nginx; then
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

# Waits until mainnet's API answers and its indexer has a cursor. The chain id is part of it: the devnet's API uses the same port.
wait_api() {
  local tries=$1 body
  if [ "$DRY" = 1 ]; then say "  would wait for $API/v1/status to show an indexed block of chain 4663"; return 0; fi
  for _ in $(seq "$tries"); do
    body=$(curl -fsS -m 5 "$API/v1/status" 2>/dev/null || true)
    if [[ $body =~ \"chainId\":\ *4663[,}] ]] && [[ $body =~ \"cursor\":\ *[0-9]+ ]]; then
      say "  the API answers for chain 4663 and the indexer has a cursor"
      return 0
    fi
    sleep 5
  done
  return 1
}
