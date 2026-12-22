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
unit_exists() { [ -n "$(systemctl list-unit-files --no-legend "$1.service" 2>/dev/null)" ]; }
unit_runs() { systemctl is-active --quiet "$1"; }
stop_unit() { ours "$1"; run systemctl disable --now "$1"; }
start_unit() { ours "$1"; run systemctl enable --now "$1"; }
container_exists() { command -v docker >/dev/null 2>&1 && docker container inspect "$1" >/dev/null 2>&1; }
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
  ln -sfn "$to" "$NGX/active.new" && mv -T "$NGX/active.new" "$NGX/active"
  if nginx -t; then
    systemctl reload nginx
    say "  $NGX/active -> $to"
    return 0
  fi
  if [ -n "$was" ]; then ln -sfn "$was" "$NGX/active.new" && mv -T "$NGX/active.new" "$NGX/active"; fi
  return 1
}

# Waits until the API answers and its indexer has a cursor.
wait_api() {
  local tries=$1 body
  if [ "$DRY" = 1 ]; then say "  would wait for $API/v1/status to show an indexed block"; return 0; fi
  for _ in $(seq "$tries"); do
    body=$(curl -fsS -m 5 "$API/v1/status" 2>/dev/null || true)
    if printf '%s' "$body" | grep -qE '"cursor": *[0-9]+'; then say "  the API answers and the indexer has a cursor"; return 0; fi
    sleep 5
  done
  return 1
}
