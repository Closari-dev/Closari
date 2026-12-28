#!/usr/bin/env bash
# The whole switch to mainnet and back on a machine that is thrown away afterwards (a CI runner): the real scripts, systemd,
# nginx, database container and services, against a made-up Base (rehearsal-rpc.ts). It shows what test.sh cannot:
# that Bun runs under every limit of the units.
#
#   CLOSARI_REHEARSAL=disposable infra/shared-host/production/rehearse.sh
#
# It creates a user and writes to /etc, /opt and /var: never run it on a machine that is kept. Needs passwordless sudo.
# The logs are the runner's, not root's.
# shellcheck disable=SC2024
set -euo pipefail
if [ "${CLOSARI_REHEARSAL:-}" != disposable ] || [ "${GITHUB_ACTIONS:-}" != true ]; then
  echo "only on a disposable CI runner"
  exit 1
fi
SRC=$(cd "$(dirname "$0")/../../.." && pwd)
MAIN=/opt/closari-mainnet
REPO=$MAIN/repo
HERE=$REPO/infra/shared-host/production
RPC_PORT=18999
WEB_PORT=18680
FACTORY=0x00000000000000000000000000000000000000f0
# A view for each stock of core's list, in its order; rehearsal-rpc.ts knows which stock token stands behind each.
mapfile -t TICKERS < <(sed -nE 's/^ +ticker: "([A-Z0-9.]+)",$/\1/p' "$SRC/packages/core/src/chain.ts")
VIEWS=()
for i in "${!TICKERS[@]}"; do VIEWS+=("$(printf '0x%040x' $((0xd1 + i)))"); done
UNITS=(closari-mainnet-indexer closari-mainnet-api closari-mainnet-mcp closari-mainnet-keeper)
step() { printf '\n######## %s\n' "$*"; }
fail() { echo "FAIL: $*"; exit 1; }
# has <text> <part>. Not "command | grep -q": grep ends at the match, and with pipefail the command's broken pipe would count.
has() { [[ $1 == *"$2"* ]]; }
show() {
  local u
  for u in "${UNITS[@]}"; do
    echo "---- $u"
    systemctl status "$u" --no-pager --lines 0 2>/dev/null | sed -n 1,5p || true
    sudo journalctl -u "$u" -n 25 --no-pager -o cat 2>/dev/null || true
  done
}
passed=0
ended() { [ "$passed" = 1 ] || show; }
trap ended EXIT

step "What the operator brings: the checkout, Bun, the dependencies, the site build, the deployment"
sudo install -d -o "$(id -un)" "$MAIN" "$MAIN/bin"
git clone --quiet --no-local "$SRC" "$REPO"
install -m 755 "$(readlink -f "$(command -v bun)")" "$MAIN/bin/bun"
(cd "$REPO" && bun install --frozen-lockfile --ignore-scripts)
views=
for i in "${!TICKERS[@]}"; do views+=${views:+$',\n'}"    \"${TICKERS[$i]}\": \"${VIEWS[$i]}\""; done
printf '{\n  "chainId": 8453,\n  "addresses": {\n    "factory": "%s"\n  },\n  "views": {\n%s\n  },\n  "block": 900,\n  "staking": null\n}\n' \
  "$FACTORY" "$views" >"$REPO/contracts/deployments/8453.json"
# What launch:docs and the commit after it do: core's list gets the views, here the made-up ones instead of whatever stands there. The switch refuses a checkout with local changes.
for i in "${!TICKERS[@]}"; do
  sed -i -E "/ticker: \"${TICKERS[$i]}\"/,/view:/s/view: (null|\"0x[0-9a-fA-F]{40}\")/view: \"${VIEWS[$i]}\"/" "$REPO/packages/core/src/chain.ts"
done
git -C "$REPO" -c user.name=rehearsal -c user.email=rehearsal@example.invalid commit --quiet -am "the views"
# The real site for Base, as in the runbook, with addresses that nobody serves.
(cd "$REPO" && VITE_CLOSARI_API_URL=https://closari.example/api VITE_CLOSARI_CHAIN_ID=8453 VITE_CLOSARI_RPC_URL=https://base-rpc.publicnode.com \
  VITE_CLOSARI_RPC_FALLBACK_URL=https://mainnet.base.org VITE_CLOSARI_FACTORY=$FACTORY bun run site:build:live) >"$RUNNER_TEMP/site.log" 2>&1 ||
  { tail -n 30 "$RUNNER_TEMP/site.log"; fail "the site build"; }

step "A chain, and a devnet and a vhost as the host has them"
echo "127.0.0.1 rpc-a.test rpc-b.test alerts.test" | sudo tee -a /etc/hosts >/dev/null
bun run "$SRC/infra/shared-host/production/rehearsal-rpc.ts" "$RPC_PORT" >"$RUNNER_TEMP/rpc.log" 2>&1 &
# Stand-ins for the units of the devnet that run there today. The API answers on the port that mainnet's uses too, and the mirror
# needs a while to catch up. closari-mcp is installed and off, so it must stay off.
DEVNET=(closari-devnet closari-indexer closari-api closari-price-mirror closari-keeper closari-testnet)
sudo install -d /srv/devnet-api/v1
echo '{"data":{"health":"ok","indexer":{"cursor":5}},"meta":{"apiVersion":"1","chainId":31337,"indexedBlock":5}}' |
  sudo tee /srv/devnet-api/v1/status >/dev/null
unit() { # <name> <command>
  printf '[Unit]\nAfter=closari-devnet.service\n[Service]\nExecStart=%s\n[Install]\nWantedBy=multi-user.target\n' "$2" |
    sudo tee "/etc/systemd/system/$1.service" >/dev/null
}
for u in closari-devnet closari-indexer closari-keeper closari-testnet closari-mcp; do unit "$u" '/bin/sleep infinity'; done
unit closari-api '/usr/bin/python3 -m http.server 18620 --bind 127.0.0.1 --directory /srv/devnet-api'
unit closari-price-mirror "/bin/sh -c 'sleep 8; echo price mirror up to date; exec sleep infinity'"
sudo systemctl daemon-reload
sudo systemctl enable --now --quiet "${DEVNET[@]}"
sudo install -d /etc/nginx/closari/devnet /var/www/closari
echo devnet | sudo tee /var/www/closari/index.html >/dev/null
echo 'location ^~ /api/ { proxy_pass http://127.0.0.1:18620/; }' | sudo tee /etc/nginx/closari/devnet/locations.conf >/dev/null
echo 'add_header X-Rehearsal "devnet" always;' | sudo tee /etc/nginx/closari/devnet/headers.conf >/dev/null
sudo ln -sfn /var/www/closari /etc/nginx/closari/devnet/site
sudo ln -sfn devnet /etc/nginx/closari/active
sudo ln -sfn /etc/nginx/sites-available/closari /etc/nginx/sites-enabled/closari
sudo tee /etc/nginx/sites-available/closari >/dev/null <<EOF
map \$http_upgrade \$closari_connection_upgrade { default upgrade; '' close; }
server {
    listen 127.0.0.1:$WEB_PORT;
    # The rehearsal says with this header who the client is.
    set_real_ip_from 127.0.0.1;
    real_ip_header X-Test-Address;
    root /etc/nginx/closari/active/site;
    include /etc/nginx/closari/active/locations.conf;
    location / {
        include /etc/nginx/closari/active/headers.conf;
        try_files \$uri /index.html;
    }
}
EOF
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl start nginx
sudo systemctl reload nginx

step "Prepare"
sudo "$HERE/prepare-mainnet.sh" --dry-run
if id closari >/dev/null 2>&1; then fail "the dry run created the user"; fi
sudo "$HERE/prepare-mainnet.sh" | tee "$RUNNER_TEMP/prepare.log"
[ "$(grep -cE '^  (keeper |relayer): 0x[0-9a-fA-F]{40}$' "$RUNNER_TEMP/prepare.log")" = 2 ] || fail "it does not print the two addresses"

step "The settings: made-up keys, two hosts for the RPCs"
set_key() { # <file> <key> <value>
  sudo sed -i "s|^$2=.*|$2=$3|" "/etc/closari/$1.env"
}
for s in indexer api keeper; do set_key "$s" RPC_URL "http://rpc-a.test:$RPC_PORT/v2/rehearsal"; done
for s in indexer keeper; do set_key "$s" RPC_URL_SECONDARY "http://rpc-b.test:$RPC_PORT/v2/rehearsal"; done
for s in indexer api keeper; do
  set_key "$s" ALERT_WEBHOOK_URL_CRITICAL https://alerts.test/critical
  set_key "$s" ALERT_WEBHOOK_URL_WARN https://alerts.test/warn
done
set_key indexer CONFIRMATIONS 0
set_key indexer REORG_WINDOW 64
set_key indexer LAUNCH_DATE 2026-12-23
set_key indexer TIMELOCK_FINAL_DELAY_BY 2026-12-30
set_key mcp MCP_ALLOWED_HOSTS localhost,127.0.0.1
[ "$(sudo sed -n 's/^TOKENS=//p' /etc/closari/keeper.env)" = "$(IFS=,; echo "${VIEWS[*]}")" ] || fail "TOKENS are not the views"

step "The probe of the registered node runs without any right, and gets the address on stdin"
printf '%s' "http://rpc-b.test:$RPC_PORT/v2/rehearsal" | sudo systemd-run --quiet --wait --pipe --collect -p DynamicUser=yes -p WorkingDirectory="$REPO" \
  "$MAIN/bin/bun" run infra/shared-host/production/try-node.ts >"$RUNNER_TEMP/node.log" 2>&1 && fail "the made-up chain has none of Base's history, and passed"
grep -q '^  ok       it is a node of Base' "$RUNNER_TEMP/node.log" || { cat "$RUNNER_TEMP/node.log"; fail "the probe does not run"; }
if grep -q rehearsal "$RUNNER_TEMP/node.log"; then fail "the probe shows the address"; fi

step "Without a backup the switch refuses, and the devnet goes on"
if echo 8453 | sudo "$HERE/switch-to-mainnet.sh" >"$RUNNER_TEMP/refused.log" 2>&1; then fail "it did not refuse"; fi
grep -q "a whole backup of the mainnet database" "$RUNNER_TEMP/refused.log" || fail "it does not name the backup"
grep -q "a country map that is not older" "$RUNNER_TEMP/refused.log" || fail "it does not name the country map"
[ "$(grep -c '^  MISSING' "$RUNNER_TEMP/refused.log")" = 7 ] || { cat "$RUNNER_TEMP/refused.log"; fail "something else is missing too"; }
for u in "${DEVNET[@]}"; do systemctl is-active --quiet "$u" || fail "$u was stopped"; done

step "The country map, from a made-up file of the real one's size, within the limits of its script"
"$MAIN/bin/bun" "$HERE/country/fixture.ts" >"$RUNNER_TEMP/countries.csv.gz"
sudo "$HERE/country/update.sh" --from "$RUNNER_TEMP/countries.csv.gz"
echo "8.8.8.0,8.8.8.255,US" | gzip >"$RUNNER_TEMP/half.csv.gz"
map=$(readlink /etc/nginx/closari/country/current)
if sudo "$HERE/country/update.sh" --from "$RUNNER_TEMP/half.csv.gz"; then fail "it took a file with one row"; fi
[ "$(readlink /etc/nginx/closari/country/current)" = "$map" ] || fail "the old map is not in place any more"
sudo systemctl enable --now --quiet closari-country.timer

step "Both backups, by their own unit, over ssh to this machine"
age-keygen -o "$RUNNER_TEMP/backup.key" 2>/dev/null
sudo sed -i "s|^BACKUP_AGE_RECIPIENT=.*|BACKUP_AGE_RECIPIENT=$(age-keygen -y "$RUNNER_TEMP/backup.key")|" /etc/closari/backup.env
sudo sed -i "s|^BACKUP_TARGET=.*|BACKUP_TARGET=$(id -un)@127.0.0.1:./|" /etc/closari/backup.env
sudo ssh-keygen -q -t ed25519 -N '' -f /etc/closari/backup/id_ed25519
mkdir -p "$HOME/closari-copies" ~/.ssh
printf 'restrict,command="/usr/bin/rrsync %s" %s\n' "$HOME/closari-copies" "$(sudo cat /etc/closari/backup/id_ed25519.pub)" >>~/.ssh/authorized_keys
chmod 700 ~/.ssh
chmod 600 ~/.ssh/authorized_keys
sudo systemctl start ssh
ssh-keyscan -t ed25519 127.0.0.1 2>/dev/null | sudo tee /etc/closari/backup/known_hosts >/dev/null
for kind in nightly weekly; do
  sudo systemctl start "closari-backup@$kind" || { sudo journalctl -u "closari-backup@$kind" -n 30 --no-pager -o cat; fail "the $kind backup"; }
  age -d -i "$RUNNER_TEMP/backup.key" -o "$RUNNER_TEMP/$kind.dump" "$HOME"/closari-copies/closari-$kind-*.dump.age
  [ "$(head -c 5 "$RUNNER_TEMP/$kind.dump")" = PGDMP ] || fail "the $kind copy is no dump"
done
sudo systemctl enable --now --quiet closari-backup-nightly.timer closari-backup-weekly.timer

step "Pull mode: the backup stays here, and another computer fetches it over the real sshd"
ssh-keygen -q -t ed25519 -N '' -f "$RUNNER_TEMP/fetch"
sudo "$REPO/infra/backup/allow-fetch.sh" <"$RUNNER_TEMP/fetch.pub"
for kind in nightly weekly; do
  sudo systemctl start "closari-backup@$kind" || { sudo journalctl -u "closari-backup@$kind" -n 30 --no-pager -o cat; fail "the $kind backup in pull mode"; }
done
ssh-keyscan -t ed25519 127.0.0.1 2>/dev/null >>~/.ssh/known_hosts
"$REPO/infra/backup/fetch.sh" closari-fetch@127.0.0.1 "$RUNNER_TEMP/fetched" "$RUNNER_TEMP/fetch" || fail "the fetch"
[ "$(find "$RUNNER_TEMP/fetched" -name '*.dump.age' | wc -l)" = 2 ] || fail "not both backups were fetched"
age -d -i "$RUNNER_TEMP/backup.key" -o "$RUNNER_TEMP/fetched.dump" "$RUNNER_TEMP"/fetched/closari-weekly-*.dump.age
[ "$(head -c 5 "$RUNNER_TEMP/fetched.dump")" = PGDMP ] || fail "the fetched copy is no dump"
# refused <what> <what it says> <command>: the command ends by itself, not well, and says that. A command that still runs after 20
# seconds was let in.
refused() {
  local what=$1 says=$2 out code=0
  shift 2
  out=$(timeout 20 "$@" 2>&1 </dev/null) || code=$?
  echo "$what: exit $code, ${out:0:200}"
  case $code in 0 | 124) fail "the fetch key was let in: $what" ;; esac
  has "$out" "$says" || fail "refused for another reason: $what"
}
fetcher=(ssh -n -i "$RUNNER_TEMP/fetch" -o IdentitiesOnly=yes -o BatchMode=yes)
refused "a command" "only: list, get" "${fetcher[@]}" closari-fetch@127.0.0.1 id
refused "a shell" "only: list, get" "${fetcher[@]}" closari-fetch@127.0.0.1
refused "another file" "only: list, get" "${fetcher[@]}" closari-fetch@127.0.0.1 "get ../../../etc/passwd"
refused "sftp" "" sftp -b /dev/null -i "$RUNNER_TEMP/fetch" -o IdentitiesOnly=yes closari-fetch@127.0.0.1
refused "a port" "" "${fetcher[@]}" -W 127.0.0.1:18633 closari-fetch@127.0.0.1
# The two that say nothing of ours were not refused because the way in is broken.
has "$("${fetcher[@]}" closari-fetch@127.0.0.1 list)" closari-weekly- || fail "the fetch key does not get in any more"

step "The switch, with each service's own check under its unit's limits"
echo 8453 | sudo "$HERE/switch-to-mainnet.sh"

step "The services run, and go on running"
sleep 30
for u in "${UNITS[@]}"; do
  systemctl is-active --quiet "$u" || fail "$u does not run"
  [ "$(systemctl show -p NRestarts --value "$u")" = 0 ] || fail "$u was restarted"
  pid=$(systemctl show -p MainPID --value "$u")
  grep -q '^Seccomp:[[:space:]]*2' "/proc/$pid/status" || fail "$u has no system call filter"
  grep -q '^CapEff:[[:space:]]*0000000000000000' "/proc/$pid/status" || fail "$u holds a capability"
  echo "$u: $(systemctl show -p MemoryCurrent --value "$u" | awk '{ printf "%d MB", $1 / 1048576 }')"
done
for u in "${DEVNET[@]}"; do if systemctl is-active --quiet "$u"; then fail "$u still runs"; fi; done
if has "$(sudo journalctl -u closari-mainnet-keeper -o cat)" '"tick failed"'; then fail "the keeper's ticks fail"; fi

step "nginx serves mainnet"
site=http://127.0.0.1:$WEB_PORT
has "$(curl -fsS -D "$RUNNER_TEMP/headers" "$site/terminal/nvda")" "Closari" || fail "not the mainnet site"
grep -i '^content-security-policy:' "$RUNNER_TEMP/headers" >"$RUNNER_TEMP/csp" || fail "not the mainnet headers"
for node in https://base-rpc.publicnode.com https://mainnet.base.org; do grep -q "connect-src[^;]*$node" "$RUNNER_TEMP/csp" || fail "a browser may not ask $node"; done
if grep -qi robinhood "$RUNNER_TEMP/csp"; then fail "a browser may ask the old chain"; fi
status=$(curl -fsS "$site/api/v1/status")
[[ $status =~ \"cursor\":\ *[0-9]+ ]] || fail "the API does not answer through nginx"
# The made-up chain has no token, and the critical alert about that is the one thing that is wrong.
has "$status" '"health":"noAssets"' || { echo "${status:0:300}"; fail "health does not say what is wrong, or says more"; }
[ "$(curl -s -o /dev/null -w '%{http_code}' "$site/testnet/rpc")" = 404 ] || fail "/testnet/ is still served"
answer=$(curl -fsS -X POST "$site/mcp" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -H 'Host: localhost' -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"rehearsal","version":"0"}}}')
has "$answer" serverInfo || fail "the MCP server does not answer through nginx"

step "The country block, through nginx and the real API"
country() { curl -fsS "$site/api/v1/geo" -H "X-Test-Address: $1" -H 'X-Closari-Country: JP'; }
for want in '8.8.8.8 "country":"US" "blocked":true' '2600:1700::1 "country":"US" "blocked":true' '2a01:4f8::1 "country":"DE" "blocked":true' \
  '130.59.31.80 "country":"CH" "blocked":true' '133.11.0.1 "country":"JP" "blocked":false' '192.0.2.1 "country":null "blocked":true'; do
  read -r address country blocked <<<"$want"
  answer=$(country "$address")
  if ! has "$answer" "$country" || ! has "$answer" "$blocked"; then echo "$answer"; fail "the country block for $address"; fi
  echo "$address: $country $blocked"
done

step "The limits for one address, in this machine's nginx"
for _ in $(seq 800); do echo "url = \"$site/api/v1/geo\""; done >"$RUNNER_TEMP/flood"
curl -s -K "$RUNNER_TEMP/flood" -H 'X-Test-Address: 198.51.100.7' -w '\ncode=%{http_code}\n' >"$RUNNER_TEMP/flooded"
let_in=$(grep -c '^code=200$' "$RUNNER_TEMP/flooded" || true)
busy=$(grep -cF '{"error":{"code":"RATE_LIMITED"' "$RUNNER_TEMP/flooded" || true)
echo "$let_in let in, $busy refused"
if [ "$let_in" -lt 300 ] || [ "$busy" -lt 100 ]; then fail "a flood of 800 is not cut off after its burst"; fi
has "$(country 133.11.0.1)" '"country":"JP"' || fail "another address suffers from it"

step "What a broken-into service could reach"
inside() { # a command with the keeper's user and limits
  local props=() line
  while IFS= read -r line; do props+=(-p "$line"); done < <(
    sed -n '/^\[Service\]/,/^\[/p' "$HERE/closari-mainnet-keeper.service" | grep -E '^[A-Z][A-Za-z]+=' | grep -vE '^(Exec|Restart)'
  )
  sudo systemd-run --quiet --wait --pipe --collect "${props[@]}" "$@"
}
# shellcheck disable=SC2016 # for the shell inside
inside /bin/sh -c 'test -n "$RPC_URL"' || fail "the stand-in for a service does not start"
# kept_from <what> <command>: root can do it, and the same command under the service's limits cannot. Without the first half a
# command that never works would count as a protection.
reached=()
kept_from() {
  local what=$1
  shift
  sudo "$@" >/dev/null 2>&1 || fail "the probe itself does not work: $what"
  if inside "$@" >/dev/null 2>&1; then reached+=("$what"); else echo "kept from it: $what"; fi
}
kept_from "the settings files" /bin/cat /etc/closari/api.env
kept_from "the API's environment, with the relayer's key" /bin/cat "/proc/$(systemctl show -p MainPID --value closari-mainnet-api)/environ"
kept_from "the database's files" /bin/ls "$MAIN/pgdata"
kept_from "writing to the checkout" /usr/bin/test -w "$REPO"
# The socket's name stays visible: systemd puts one in its place that nobody can open.
kept_from "Docker" /usr/bin/curl -fsS -m 5 --unix-socket /run/docker.sock http://docker/_ping
[ "$(inside /usr/bin/stat -c %a /run/docker.sock)" = 0 ] || reached+=("Docker's own socket")
[ ${#reached[@]} = 0 ] || fail "a service reaches: ${reached[*]}"

step "A host that is half changed does not start against the old chain, and a node that is away stops no start"
start_says() { # what the check before the start said the last time
  sudo journalctl -u closari-mainnet-keeper -o cat "_SYSTEMD_INVOCATION_ID=$(systemctl show -p InvocationID --value closari-mainnet-keeper)" || true
}
sudo cp -p /etc/closari/keeper.env /etc/closari/keeper.before
set_key keeper RPC_URL_SECONDARY https://rpc.mainnet.chain.robinhood.com
if sudo systemctl restart closari-mainnet-keeper; then fail "the keeper started with a node of Robinhood Chain"; fi
has "$(start_says)" "NOT STARTED, Closari runs on Base (8453): RPC_URL_SECONDARY is a node of Robinhood Chain" || fail "it does not say why"
sudo systemctl stop closari-mainnet-keeper
set_key keeper RPC_URL http://nobody.invalid
set_key keeper RPC_URL_SECONDARY http://nobody-either.invalid
sudo systemctl restart closari-mainnet-keeper || fail "without its nodes the keeper is not even started"
if has "$(start_says)" "NOT STARTED"; then fail "the check before the start asked for a node"; fi
sudo mv /etc/closari/keeper.before /etc/closari/keeper.env
sudo systemctl restart closari-mainnet-keeper || fail "the keeper does not start again"

step "The devnet's deploy script keeps off"
if "$REPO/infra/shared-host/deploy.sh" example.invalid; then fail "deploy.sh did not refuse"; fi

step "Repeated while mainnet runs: its own ports are no obstacle"
echo 8453 | sudo "$HERE/switch-to-mainnet.sh" >"$RUNNER_TEMP/repeat.log" 2>&1 || { cat "$RUNNER_TEMP/repeat.log"; fail "the repeated switch"; }

step "And back"
echo "stop mainnet" | sudo "$HERE/switch-to-devnet.sh"
started() { systemctl show -p ActiveEnterTimestampMonotonic --value "$1"; }
for u in "${DEVNET[@]}"; do systemctl is-active --quiet "$u" || fail "$u is not back"; done
if systemctl is-active --quiet closari-mcp; then fail "closari-mcp was off before and runs now"; fi
[ $(($(started closari-keeper) - $(started closari-price-mirror))) -ge 8000000 ] || fail "the keeper did not wait for the price mirror"
for u in "${UNITS[@]}"; do if systemctl is-active --quiet "$u"; then fail "$u still runs"; fi; done
has "$(curl -fsS "$site/api/v1/status")" '"chainId":31337' || fail "nginx does not serve the devnet"
sudo nginx -t || fail "the devnet's nginx does not go with mainnet's limits lying there"

[ "$(docker container inspect -f '{{.State.Running}}' closari-mainnet-postgres)" = false ] || fail "mainnet's database still runs"

step "Forward once more, days later: the database is stopped and the last backup is old"
sudo touch -d '3 days ago' /var/lib/closari-backup/last-success
if echo no | sudo "$HERE/switch-to-mainnet.sh" >"$RUNNER_TEMP/declined.log" 2>&1; then fail "it went on without the chain id"; fi
[ "$(docker container inspect -f '{{.State.Running}}' closari-mainnet-postgres)" = false ] || fail "a switch that was declined left the database running"
[ -n "$(find /var/lib/closari-backup/last-success -newermt '10 minutes ago')" ] || { cat "$RUNNER_TEMP/declined.log"; fail "it made no new backup"; }
echo 8453 | sudo "$HERE/switch-to-mainnet.sh" >"$RUNNER_TEMP/again.log" 2>&1 || { cat "$RUNNER_TEMP/again.log"; fail "the second switch"; }
[[ $(curl -fsS "$site/api/v1/status") =~ \"cursor\":\ *[0-9]+ ]] || fail "the API does not answer after the second switch"
passed=1
echo
echo "rehearsal passed"
