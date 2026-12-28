#!/usr/bin/env bash
# Tests prepare-mainnet.sh, switch-to-mainnet.sh and switch-to-devnet.sh. Only for a disposable container: it writes to
# /etc, /opt and /var. The user, files and permissions are real; systemd, Docker, nginx, git, bun and curl are stand-ins that
# write down how they were called.
#
#   docker run --rm --network none -v "$PWD:/src:ro" ubuntu:24.04 bash /src/infra/shared-host/production/test.sh
# ok() takes the result of the condition before it.
# shellcheck disable=SC2319
set -uo pipefail
# It deletes whole folders below: a container alone is no proof, one without any of them is.
if [ ! -f /.dockerenv ] || [ -e /etc/nginx ] || [ -e /etc/closari ] || [ -e /opt/closari-mainnet ] || [ -e /var/www ]; then
  echo "only in a fresh disposable container"
  exit 1
fi
SRC=$(cd "$(dirname "$0")" && pwd)
CALLS=/tmp/calls
SYS=/tmp/units     # one file per unit; its content is "active" or "inactive"
BIN=/tmp/bin
SECRET=5ecretValue0123456789
FACTORY=0x1111111111111111111111111111111111111111
# The stocks of core's list, however many they are, each with a made-up view: 0xAA...01, 0xAA...02 and so on.
mapfile -t TICKERS < <(sed -nE 's/^ +ticker: "([A-Z0-9.]+)",$/\1/p' "$SRC/../../../packages/core/src/chain.ts")
VIEWS=()
for i in "${!TICKERS[@]}"; do VIEWS+=("$(printf '0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA%02d' $((i + 1)))"); done
VIEW1=${VIEWS[0]}
LAST=${TICKERS[-1]}
TOKENS=$(IFS=,; echo "${VIEWS[*]}")
passed=0
failed=0

ok() { if [ "$2" = 0 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: $1"; fi; }
# No pipe into "grep -q": it ends at the match, and with pipefail the broken pipe behind it would turn a find into a miss.
has() { [[ $OUT == *"$2"* ]]; ok "$1" $?; }
hasnt() { [[ $OUT != *"$2"* ]]; ok "$1" $?; }
called() { grep -qF -- "$2" "$CALLS"; ok "$1" $?; }
not_called() { ! grep -qE -- "$2" "$CALLS"; ok "$1" $?; }
# The line number of a call; the order of two calls.
line() { grep -nF -- "$1" "$CALLS" | sed -n 1p | cut -d: -f1; }
before() { local a b; a=$(line "$2"); b=$(line "$3"); [ -n "$a" ] && [ -n "$b" ] && [ "$a" -lt "$b" ]; ok "$1" $?; }
# run_script <name> <input> [args]: runs it, keeps its output in OUT and its exit code in CODE.
run_script() {
  local name=$1 input=$2
  shift 2
  : >"$CALLS"
  OUT=$(printf '%s\n' "$input" | PATH="$BIN:$PATH" bash "$HERE/$name" "$@" 2>&1)
  CODE=$?
}
CHANGES='^(systemctl (enable|disable|start|stop|reload|daemon)|docker (run|start|stop|rm|update)|systemd-run|useradd)'

stub() { cat >"$BIN/$1"; chmod +x "$BIN/$1"; }
make_stubs() {
  mkdir -p "$BIN" "$SYS"
  stub systemctl <<'E'
#!/usr/bin/env bash
echo "systemctl $*" >>/tmp/calls
u=${!#}; f=/tmp/units/${u%.service}
[ ! -e /tmp/systemd-silent ] || exit 1
state=$(cat "$f" 2>/dev/null)
case "$*" in *MainPID*) echo 1; exit 0 ;; *InvocationID*) echo run1; exit 0 ;; esac
case $1 in
  start) if [ "$u" = closari-backup@nightly ]; then [ ! -e /tmp/backup-fails ] || exit 1; echo stamp >/var/lib/closari-backup/last-success; fi ;;
  reload) [ -e /tmp/nginx-stays ] || echo $(($(cat /tmp/nginx-gen 2>/dev/null || echo 100) + 1)) >/tmp/nginx-gen ;;
  show)
    if [ -z "$state" ] && [ ! -e "/etc/systemd/system/$u" ]; then printf 'LoadState=not-found\nActiveState=inactive\nUnitFileState=\n'
    elif [ "$state" = active ]; then printf 'LoadState=loaded\nActiveState=active\nUnitFileState=enabled\n'
    else printf 'LoadState=loaded\nActiveState=inactive\nUnitFileState=disabled\n'; fi ;;
  is-active | is-enabled) [ "$state" = active ] ;;
  disable) [ -e "/tmp/stays-up/${u%.service}" ] || echo inactive >"$f" ;;
  enable) [ ! -e "/tmp/fails/${u%.service}" ] || exit 1; [ -e "/tmp/ends/${u%.service}" ] || echo active >"$f" ;;
esac
E
  stub docker <<'E'
#!/usr/bin/env bash
echo "docker $*" >>/tmp/calls
case "$1 $2" in
  "info ") [ ! -e /tmp/docker-silent ] ;;
  "container inspect")
    if [ "$3" = -f ]; then [ ! -e /tmp/docker-vague ] && cat "/tmp/containers/$5"; else [ -e "/tmp/containers/$3" ]; fi ;;
  "run -d") mkdir -p /tmp/containers; echo true >/tmp/containers/closari-mainnet-postgres ;;
  "start "*) echo true >"/tmp/containers/$2" ;;
  "stop "*) echo false >"/tmp/containers/$2" ;;
  "exec "*pg_isready* | "exec closari"*) [ ! -e "/tmp/db-down/$2" ] ;;
  "exec -i") cat >/tmp/sql; echo "$INDEXER_DB_PASSWORD $API_DB_PASSWORD" >/tmp/sql-env ;;
esac
E
  stub nginx <<'E'
#!/usr/bin/env bash
echo "nginx $* active=$(readlink /etc/nginx/closari/active)" >>/tmp/calls
[ "$(readlink /etc/nginx/closari/active)" != "$(cat /tmp/nginx-refuses 2>/dev/null)" ]
E
  stub git <<'E'
#!/usr/bin/env bash
case "$*" in *status*) [ ! -e /tmp/git-silent ] || exit 128; cat /tmp/git-status 2>/dev/null; true ;; *rev-parse*) echo abc123 ;; esac
E
  stub curl <<'E'
#!/usr/bin/env bash
echo "curl $*" >>/tmp/calls
case "$*" in *http_code*) cat >/dev/null; cat /tmp/hook-answers; exit 0 ;; esac
[ -e /tmp/api-down ] && exit 7
if [ -e /tmp/api-chain ]; then chain=$(cat /tmp/api-chain); elif [ "$(cat /tmp/units/closari-mainnet-api 2>/dev/null)" = active ]; then chain=8453; else chain=31337; fi
echo "{\"data\":{\"indexer\":{\"cursor\":12345}},\"meta\":{\"apiVersion\":\"1\",\"chainId\":$chain,\"indexedBlock\":1}}"
E
  stub systemd-run <<'E'
#!/usr/bin/env bash
echo "systemd-run $*" >>/tmp/calls
case "$*" in
  *address-of*) exec /opt/closari-mainnet/bin/bun run address-of ;;
  *try-node*) cat >/tmp/node-asked; [ ! -e /tmp/node-lacks ] || { echo "  MISSING  $(cat /tmp/node-lacks)"; echo "at https://leaked.test/$(cat /tmp/node-asked)" >&2; exit 1; } ;;
  *bundle-check*) [ ! -e /tmp/site-of-old-chain ] || exit 1; cat /tmp/bundle-says 2>/dev/null; exit 0 ;;
esac
! grep -qsF "$(printf '%s' "$*" | grep -oE 'apps/[a-z]+' | sed -n 1p)" /tmp/check-fails
E
  stub unshare <<'E'
#!/usr/bin/env bash
echo "unshare $*" >>/tmp/calls
[ ! -e /tmp/mainnet-clashes ]
E
  stub openssl <<'E'
#!/usr/bin/env bash
od -An -N"${!#}" -tx1 /dev/urandom | tr -d ' \n'
E
  stub ss <<'E'
#!/usr/bin/env bash
cat /tmp/listening 2>/dev/null || true
E
  stub ps <<'E'
#!/usr/bin/env bash
echo " $(cat /tmp/nginx-gen 2>/dev/null || echo 100) nginx: worker process"
echo " 7 nginx: worker process is shutting down"
E
  stub journalctl <<'E'
#!/usr/bin/env bash
echo "journalctl $*" >>/tmp/calls
[ -e /tmp/mirror-behind ] || echo '{"level":"info","msg":"price mirror up to date"}'
E
  stub sleep <<'E'
#!/usr/bin/env bash
exit 0
E
}

# The host as it is today: the devnet and its services run, beside another project's.
fresh_host() {
  rm -rf /tmp/bundle-says /tmp/site-of-old-chain /tmp/country-wrong /tmp/mainnet-clashes /tmp/docker-vague /tmp/db-down /tmp/backup-fails /tmp/nginx-stays /tmp/mirror-behind /tmp/fails /tmp/ends /tmp/git-silent /tmp/systemd-silent /tmp/docker-silent /tmp/api-chain /tmp/listening /tmp/stays-up /opt/closari-mainnet /etc/closari /etc/nginx /var/www /var/lib/closari-* /tmp/containers "$SYS" /tmp/nginx-refuses \
    /tmp/api-down /tmp/check-fails /tmp/git-status /etc/systemd/system/closari-*
  for s in "" -indexer -api -mcp -keeper; do userdel closari$s; done 2>/dev/null
  mkdir -p "$SYS" /tmp/containers /etc/nginx/sites-available /etc/nginx/sites-enabled /etc/systemd/system
  for u in testnet price-mirror mcp api indexer devnet; do echo active >"$SYS/closari-$u"; done
  echo inactive >"$SYS/closari-keeper"
  echo active >"$SYS/otherproject"
  echo true | tee /tmp/containers/closari-postgres >/tmp/containers/otherproject-db
  mkdir -p /etc/nginx/closari/devnet
  echo '# devnet' >/etc/nginx/closari/devnet/locations.conf
  ln -s devnet /etc/nginx/closari/active
  printf '%s\n' 'root /etc/nginx/closari/active/site;' 'include /etc/nginx/closari/active/locations.conf;' \
    '  include /etc/nginx/closari/active/headers.conf;' >/etc/nginx/sites-available/closari
  ln -s /etc/nginx/sites-available/closari /etc/nginx/sites-enabled/closari # as deploy.sh does
  echo 'server { }' >/etc/nginx/sites-enabled/otherproject
}
# What the operator brings: the checkout, Bun and the site build.
checkout() {
  local r=/opt/closari-mainnet/repo s i views=
  mkdir -p "$r/.git" "$r/node_modules" "$r/contracts/deployments" "$r/apps/site/dist/assets" /opt/closari-mainnet/bin "$r/infra/shared-host"
  cp -r "$SRC" "$r/infra/shared-host/"
  cp -r "$SRC/../../postgres-init" "$r/infra/"
  for s in indexer api keeper; do mkdir -p "$r/apps/$s/src"; echo 'if (argv.includes("--check"))' >"$r/apps/$s/src/main.ts"; done
  cp -r "$SRC/../../backup" "$r/infra/"
  mkdir -p "$r/apps/keeper/scripts"
  # The real one starts a private nginx; the rehearsal runs it.
  cat >"$r/infra/shared-host/production/country/try.sh" <<'E'
#!/bin/bash
[ -e "$1/v4.map" ] && [ ! -e /tmp/country-wrong ]
E
  mkdir -p "$r/apps/mcp/src"
  echo 'if (argv.includes("--check"))' >"$r/apps/mcp/src/main-http.ts"
  echo 1.4.2 >"$r/.bun-version"
  # The address of a key is made up from its end: enough to see that the right key was asked about, on stdin.
  cat >/opt/closari-mainnet/bin/bun <<'E'
#!/bin/bash
case "$*" in
  *address-of*) read -r k; [ ${#k} = 66 ] || exit 1; echo "0xADDRESS${k: -6}" ;;
  *) echo 1.4.2 ;;
esac
E
  chmod +x /opt/closari-mainnet/bin/bun
  echo '<html>' >"$r/apps/site/dist/index.html"
  echo "const f='$FACTORY'" >"$r/apps/site/dist/assets/a.js"
  echo 'add_header X y always;' >"$r/apps/site/dist/security-headers.conf"
  mkdir -p "$r/packages/core/src/calendar"
  echo '// days' >"$r/packages/core/src/calendar/left-out.ts"
  echo 'import { leftOut } from "@closari/core";' >"$r/apps/keeper/src/keeper.ts"
  # As launch:docs leaves it: the views of the record are in core's list. The made-up ones take the place of whatever stands there.
  cp "$SRC/../../../packages/core/src/chain.ts" "$r/packages/core/src/chain.ts"
  for i in "${!TICKERS[@]}"; do
    sed -i -E "/ticker: \"${TICKERS[$i]}\"/,/view:/s/view: (null|\"0x[0-9a-fA-F]{40}\")/view: \"${VIEWS[$i]}\"/" "$r/packages/core/src/chain.ts"
    views+=${views:+$',\n'}"  \"${TICKERS[$i]}\": \"${VIEWS[$i]}\""
  done
  printf '{\n "chainId": 8453,\n "addresses": {"factory": "%s"},\n "views": {\n%s\n },\n "block": 777,\n "transactions": {"factory": "0x%064d"},\n "staking": {"block": 999}\n}\n' \
    "$FACTORY" "$views" 0 >"$r/contracts/deployments/8453.json"
  HERE=$r/infra/shared-host/production
}
fill_env() {
  local f
  for f in /etc/closari/*.env; do sed -i -E "s|^([A-Z0-9_]+)=\$|\1=$SECRET|" "$f"; done
  backed_up
}
backed_up() {
  mkdir -p /var/lib/closari-backup
  echo stamp | tee /var/lib/closari-backup/last-success >/var/lib/closari-backup/last-success-weekly
  echo active | tee "$SYS/closari-backup-nightly.timer" >"$SYS/closari-backup-weekly.timer"
}
C=/etc/nginx/closari/country
with_country() {
  mkdir -p $C/20261204T034000 /etc/nginx/conf.d
  touch $C/20261204T034000/v4.map $C/20261204T034000/v6.map $C/20261204T034000/v6part.map
  ln -sfn 20261204T034000 $C/current
  cp $HERE/country/nginx-country.conf /etc/nginx/conf.d/closari-country.conf
  echo active >"$SYS/closari-country.timer"
}
ready_host() { fresh_host; checkout; run_script prepare-mainnet.sh ''; fill_env; with_country; }
everything() { find /etc /opt /var/www /var/lib "$SYS" /tmp/containers -printf '%p %m %u %g %s %T@ %l\n' 2>/dev/null | sort | md5sum; }

make_stubs
HERE=$SRC

# ---- a dry run changes nothing and names what is missing, on a host with nothing on it and on a ready one
fresh_host
for s in prepare-mainnet.sh switch-to-mainnet.sh switch-to-devnet.sh; do
  was=$(everything)
  run_script "$s" '' --dry-run
  ok "$s --dry-run ends well on an unprepared host" "$CODE"
  [ "$was" = "$(everything)" ]; ok "$s --dry-run changes no file" $?
  not_called "$s --dry-run calls nothing that changes something" "$CHANGES"
done
run_script switch-to-mainnet.sh '' --dry-run
has "the dry run names a missing deployment" "MISSING  contracts/deployments/8453.json"
has "the dry run shows that the test network stops" "would run: systemctl disable --now closari-testnet"
# Nothing equals nothing: on a host without any of it, no check may pass for want of something to compare.
for what in "/opt/closari-mainnet/bin/bun" "the user closari-keeper" "nginx: a country map" "nginx: it knows the country" "the site build" "the checkout has no local" \
  "this build's keeper has a --check" "this build's keeper leaves out"; do has "missing on an unprepared host: $what" "MISSING  $what"; done
run_script switch-to-mainnet.sh '' --now
[ "$CODE" != 0 ]; ok "an unknown argument is refused" $?

# ---- without what must hold, nothing changes
was=$(everything)
run_script switch-to-mainnet.sh 8453
[ "$CODE" = 1 ]; ok "an unprepared host is refused" $?
has "it says that nothing was changed" "nothing was changed"
[ "$was" = "$(everything)" ]; ok "a refusal changes no file" $?
not_called "a refusal calls nothing that changes something" "$CHANGES"

# ---- prepare
fresh_host
checkout
run_script prepare-mainnet.sh ''
ok "prepare ends well" "$CODE"
for s in indexer api mcp keeper; do
  [ "$(getent passwd closari-$s | cut -d: -f7)" = /usr/sbin/nologin ] && [ "$(id -nG closari-$s)" = closari-$s ]
  ok "closari-$s cannot log in and has no other group" $?
  [ "$(grep -cE "^(User|Group)=closari-$s\$" $HERE/closari-mainnet-$s.service)" = 2 ]; ok "the $s runs as its own user" $?
done
for s in indexer api mcp keeper; do
  [ "$(stat -c '%U:%G:%a' "/etc/closari/$s.env")" = root:root:600 ]; ok "$s.env is root's alone" $?
done
E=/etc/closari
grep -qE '^KEEPER_PRIVATE_KEY=0x[0-9a-f]{64}$' $E/keeper.env && ! grep -q KEEPER_PRIVATE_KEY $E/api.env $E/mcp.env $E/indexer.env
ok "only the keeper gets the keeper's key" $?
grep -qE '^RELAYER_PRIVATE_KEY=0x[0-9a-f]{64}$' $E/api.env && ! grep -q RELAYER_PRIVATE_KEY $E/keeper.env $E/mcp.env $E/indexer.env
ok "only the API gets the relayer's key" $?
[ "$(grep -c '^FACTORY_ADDRESS=' $E/keeper.env)" = 1 ] && grep -qx "FACTORY_ADDRESS=$FACTORY" $E/keeper.env
ok "the factory's address is written once, and is not its transaction" $?
grep -qx START_BLOCK=777 $E/indexer.env; ok "START_BLOCK is the deploy's block, not staking's" $?
[ ${#TICKERS[@]} -ge 3 ] && grep -qx "TOKENS=$TOKENS" $E/keeper.env; ok "TOKENS are the views of the record, one for each stock of core's list" $?
has "each view is shown beside Coinbase's token" "NVDA   view $VIEW1   token 0xb20000000000000000000078ee7ce2fE4908108C"
hasnt "nothing of the old chain is found on a fresh host" "CHANGE in"
pw=$(cat $E/postgres/api)
grep -qx "DATABASE_URL=postgres://closari_api:$pw@127.0.0.1:18633/closari" $E/api.env; ok "the API gets its own database role" $?
! grep -qF "$pw" "$CALLS" && [[ $OUT != *"$pw"* ]]; ok "no password is in an argument or in the output" $?
grep -q 'ALTER ROLE closari_api PASSWORD' /tmp/sql && ! grep -qF "$pw" /tmp/sql; ok "the roles' SQL holds no password" $?
[ "$(cat /tmp/sql-env)" = "$(cat $E/postgres/indexer) $pw" ]; ok "the passwords reach it in the environment" $?
[ "$(readlink /etc/nginx/closari/active)" = devnet ]; ok "prepare leaves nginx with the devnet" $?
not_called "prepare starts and stops no service" 'systemctl (enable|disable|start|stop)'
sum=$(cat $E/*.env $E/postgres/* | sort | md5sum)
run_script prepare-mainnet.sh ''
[ "$CODE" = 0 ] && [ "$sum" = "$(cat $E/*.env $E/postgres/* | sort | md5sum)" ]; ok "a second run keeps every password and setting" $?

[ "$(stat -c %a /etc/closari/backup.env)" = 600 ] && [ -e "/etc/systemd/system/closari-backup@.service" ]
ok "the backup's settings are root's alone, and its unit is there" $?

grep -qx TX_RPC=secondary $E/keeper.env; ok "the keeper sends through its second node" $?
k=$(sed -n 's/^KEEPER_PRIVATE_KEY=//p' $E/keeper.env)
has "the keeper's address is printed" "0xADDRESS${k: -6}"
hasnt "its key is not" "$k"
! grep -qF "$k" "$CALLS"; ok "nor is the key in an argument" $?
sed -i '/^RELAYER_PRIVATE_KEY=/d' $E/api.env
run_script prepare-mainnet.sh ''
! grep -q RELAYER_PRIVATE_KEY $E/api.env; ok "a line that was taken out stays out" $?
sed -i 's/^KEEPER_PRIVATE_KEY=.*/KEEPER_PRIVATE_KEY=0xshort/' $E/keeper.env
run_script prepare-mainnet.sh ''
[ "$CODE" = 1 ] && grep -qx KEEPER_PRIVATE_KEY=0xshort $E/keeper.env; ok "a value that is no key is named, never replaced" $?
has "and says where" "KEEPER_PRIVATE_KEY in keeper.env is not a private key"

# ---- a host that an earlier version prepared: one user and one group for all four, and settings that were filled in
fresh_host
checkout
run_script prepare-mainnet.sh ''
fill_env
useradd --system --user-group --no-create-home --shell /usr/sbin/nologin closari
chown root:closari $E $E/{indexer,api,mcp,keeper}.env
chmod 750 $E
chmod 640 $E/{indexer,api,mcp,keeper}.env
for s in indexer api mcp keeper; do userdel closari-$s; done
sed -i 's/^GEOFENCE_MODE=.*/GEOFENCE_MODE=header/' $E/api.env
sum=$(cat $E/*.env $E/postgres/* | sort | md5sum)
run_script prepare-mainnet.sh ''
ok "prepare upgrades a host of the earlier version" "$CODE"
[ "$sum" = "$(cat $E/*.env $E/postgres/* | sort | md5sum)" ]; ok "every key, password and setting is the same" $?
[ "$(stat -c '%U:%G:%a' $E $E/{indexer,api,mcp,keeper}.env | sort | uniq -c | tr -s ' ')" = "$(printf ' 4 root:root:600\n 1 root:root:700')" ]
ok "the old group reads nothing any more" $?
for s in indexer api mcp keeper; do id closari-$s >/dev/null 2>&1; ok "closari-$s is there" $?; done
k=$(sed -n 's/^KEEPER_PRIVATE_KEY=//p' $E/keeper.env)
has "the keeper keeps its address" "0xADDRESS${k: -6}"

# ---- a host that was prepared for Robinhood Chain: what is the operator's stays and is named, what is the record's is written
fresh_host
checkout
run_script prepare-mainnet.sh ''
fill_env
sed -i "s|^RPC_URL=.*|RPC_URL=https://rpc.mainnet.chain.robinhood.com|; s|^RPC_URL_SECONDARY=.*|RPC_URL_SECONDARY=https://robinhood-mainnet.g.test/v2/$SECRET|; s|^TOKENS=.*|TOKENS=0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec|" $E/keeper.env
k=$(sed -n 's/^KEEPER_PRIVATE_KEY=//p' $E/keeper.env)
run_script prepare-mainnet.sh ''
ok "prepare ends well on a host of the old chain" "$CODE"
has "it names the settings to change" "CHANGE in /etc/closari/keeper.env, a node of Robinhood Chain where one of Base belongs: RPC_URL RPC_URL_SECONDARY"
hasnt "and none of a file that is right" "CHANGE in /etc/closari/api.env"
hasnt "without a value" "$SECRET"
grep -qx "TOKENS=$TOKENS" $E/keeper.env; ok "the old stocks are replaced by the views" $?
grep -qx "KEEPER_PRIVATE_KEY=$k" $E/keeper.env; ok "the key stays" $?
D=/opt/closari-mainnet/repo/contracts/deployments
CORE=/opt/closari-mainnet/repo/packages/core/src/chain.ts
prepare_refuses() { # <what> <what it says>, after the change
  run_script prepare-mainnet.sh ''
  [ "$CODE" = 1 ]; ok "prepare refuses: $1" $?
  has "and names it: $1" "MISSING  $2"
  not_called "and changes nothing: $1" 'docker (run|start|stop|exec -i)|migrate'
}
checkout
sed -i 's/"chainId": 8453/"chainId": 4663/' $D/8453.json
prepare_refuses "a record that says 4663" "contracts/deployments/8453.json is a deployment on Base"
checkout
sed -i 's/"chainId": 8453/"chainId": 84532/' $D/8453.json
prepare_refuses "a record of Base's test network" "contracts/deployments/8453.json is a deployment on Base"
checkout
cp $D/8453.json $D/4663.json
prepare_refuses "a record of Robinhood Chain beside it" "no deployment of Robinhood Chain"
rm $D/4663.json
checkout
sed -i -E 's/view: "0x[0-9a-fA-F]{40}"/view: null/' $CORE
prepare_refuses "core's list without the views" "the record's views are the ones in packages/core/src/chain.ts"
checkout
sed -i "s/$VIEW1/0xdddddddddddddddddddddddddddddddddddddddd/" $D/8453.json
prepare_refuses "another view in the record than in core's list" "the record's views are the ones in packages/core/src/chain.ts"
checkout
sed -i "/\"$LAST\"/d; s/\"${VIEWS[-2]}\",/\"${VIEWS[-2]}\"/" $D/8453.json
prepare_refuses "a stock in core's list that the record lacks" "the record's views are the ones in packages/core/src/chain.ts"
checkout
touch /tmp/site-of-old-chain
prepare_refuses "a site build for the old chain" "that build is for Base"
rm /tmp/site-of-old-chain
echo "NOT READY FOR THE LAUNCH: no reader contract (view) for NVDA" >/tmp/bundle-says
prepare_refuses "a site build without the views" "that build is for Base, with a view for every stock"
rm /tmp/bundle-says

# ---- the deployment that is committed, with core's list as it is committed: the pair that the real host gets
real=$SRC/../../../contracts/deployments/8453.json
if [ -e "$real" ]; then
  ready_host
  cp "$real" $D/8453.json
  cp "$SRC/../../../packages/core/src/chain.ts" $CORE
  factory=$(sed -nE 's/^ +"factory": "(0x[0-9a-fA-F]{40})",$/\1/p' "$real")
  block=$(sed -nE 's/^  "block": ([0-9]+),$/\1/p' "$real")
  echo "const f='$factory'" >/opt/closari-mainnet/repo/apps/site/dist/assets/a.js
  run_script prepare-mainnet.sh ''
  ok "prepare takes the committed deployment" "$CODE"
  [ -n "$factory" ] && [ "$(grep -lx "FACTORY_ADDRESS=$factory" $E/{indexer,api,keeper}.env | wc -l)" = 3 ]; ok "its factory is in all three files" $?
  [ -n "$block" ] && [ "$(grep -lx "START_BLOCK=$block" $E/{indexer,keeper}.env | wc -l)" = 2 ]; ok "and its block in two" $?
  tokens=$(sed -n 's/^TOKENS=//p' $E/keeper.env)
  [ "$(tr , '\n' <<<"$tokens" | grep -cxE '0x[0-9a-fA-F]{40}')" = ${#TICKERS[@]} ]; ok "TOKENS has one view for each stock of core's list" $?
  for i in "${!TICKERS[@]}"; do
    view=$(cut -d, -f$((i + 1)) <<<"$tokens")
    [ "$(grep -A4 "ticker: \"${TICKERS[$i]}\"" $CORE | grep -cF "view: \"$view\"")" = 1 ]; ok "the view of ${TICKERS[$i]} is core's" $?
  done
  run_script switch-to-mainnet.sh 8453
  ok "and the switch goes through with it" "$CODE"
fi

# ---- on-base.sh, which runs before each unit starts: local files only, and no word from anybody else
before_start() { # <settings...>
  : >"$CALLS"
  OUT=$(env -i PATH="$BIN:/usr/bin:/bin" "$@" bash "$HERE/on-base.sh" 2>&1)
  CODE=$?
}
checkout
good=("FACTORY_ADDRESS=$FACTORY" RPC_URL=https://node-a.test/v2/k4663 RPC_URL_SECONDARY=https://node-b.test)
before_start "${good[@]}"
[ "$CODE" = 0 ] && [ -z "$OUT" ]; ok "a unit with Base's settings starts, without a word" $?
before_start CLOSARI_API_URL=http://127.0.0.1:18620
ok "the MCP server starts: it has no factory and no node" "$CODE"
[ ! -s "$CALLS" ]; ok "nobody was asked: no systemd, no Docker, no curl, no Bun" $?
before_start "${good[@]}" RPC_URL_SECONDARY="https://rpc.mainnet.chain.robinhood.com/$SECRET"
[ "$CODE" = 1 ]; ok "a unit with a node of the old chain does not start" $?
has "it names the setting and Base" "Closari runs on Base (8453): RPC_URL_SECONDARY is a node of Robinhood Chain"
hasnt "and not its value" "$SECRET"
before_start "${good[@]}" FACTORY_ADDRESS=0x2222222222222222222222222222222222222222
[ "$CODE" = 1 ]; ok "nor with another factory" $?
has "which is named" "FACTORY_ADDRESS is not the factory"
before_start "${good[@]}" FACTORY_ADDRESS=
[ "$CODE" = 1 ]; ok "nor with an empty one" $?
mv $D/8453.json $D/4663.json
before_start "${good[@]}"
[ "$CODE" = 1 ]; ok "nor with a deployment of the old chain only" $?
has "it says what is there" "4663.json is Robinhood Chain's"
rm $D/4663.json
before_start "${good[@]}"
[ "$CODE" = 1 ]; ok "nor without any" $?
for s in indexer api mcp keeper; do
  grep -qx "ExecStartPre=/bin/bash /opt/closari-mainnet/repo/infra/shared-host/production/on-base.sh" $HERE/closari-mainnet-$s.service
  ok "the $s has the check before its start" $?
done

# ---- an update of mainnet: the API stops before the migrations
ready_host
echo active >"$SYS/closari-mainnet-api"
run_script prepare-mainnet.sh ''
[ "$CODE" = 1 ]; ok "prepare refuses while mainnet's API runs" $?
has "and says so" "MISSING  closari-mainnet-api does not run"
not_called "nothing is migrated then" 'packages/db/scripts/migrate'
echo inactive >"$SYS/closari-mainnet-api"
run_script prepare-mainnet.sh ''
ok "and goes on once it is stopped" "$CODE"
touch /tmp/systemd-silent
run_script prepare-mainnet.sh ''
[ "$CODE" = 1 ]; ok "a systemd that says nothing is no proof that it is stopped" $?
rm /tmp/systemd-silent

# ---- a change of the site alone, while mainnet runs: no service, no database, no setting
W=/var/www/closari-mainnet
R0=/opt/closari-mainnet/repo
served() { # mainnet runs, its site has a part that the next build does not have, and there is a next build
  ready_host
  ln -sfn mainnet /etc/nginx/closari/active
  for u in indexer api mcp keeper; do echo active >"$SYS/closari-mainnet-$u"; done
  echo old >$W/assets/old-1a2b.js
  echo '<html>new' >$R0/apps/site/dist/index.html
  echo 'add_header X new always;' >$R0/apps/site/dist/security-headers.conf
  echo '# one more' >>"$HERE/nginx-locations.conf"
  echo '# a new limit' >>"$HERE/nginx-limits.conf"
}
L0=/etc/nginx/conf.d/closari-mainnet-limits.conf
settings() { cat $E/*.env $E/postgres/* | sort | md5sum; }
of_before() { [ -s $L0 ] && ! grep -q 'a new limit' $L0 && grep -qx '<html>' $W/index.html && ! grep -q new /etc/nginx/closari/mainnet/headers.conf && ! grep -q 'one more' /etc/nginx/closari/mainnet/locations.conf; }
served
was=$(everything)
run_script prepare-mainnet.sh '' --site-only --dry-run
ok "a dry run of the site alone ends well" "$CODE"
[ "$was" = "$(everything)" ]; ok "and changes nothing" $?
sum=$(settings)
run_script prepare-mainnet.sh '' --site-only
ok "the site alone goes in while the services run" "$CODE"
grep -q new $W/index.html && [ -e $W/assets/a.js ]; ok "the new build is served" $?
cmp -s $R0/apps/site/dist/security-headers.conf /etc/nginx/closari/mainnet/headers.conf && grep -q 'one more' /etc/nginx/closari/mainnet/locations.conf &&
  grep -q 'a new limit' $L0
ok "with its headers and nginx's locations and limits" $?
[ -e $W/assets/old-1a2b.js ]; ok "an open page still finds the parts of its build" $?
grep -qx '<html>' $W.old/index.html; ok "the build of before is beside it" $?
[ "$sum" = "$(settings)" ]; ok "no setting and no password changes" $?
before "nginx is asked, and then reads it anew" "nginx -t" "systemctl reload nginx"
not_called "no service is stopped or started, and no database touched" 'systemctl (enable|disable|start|stop|restart|daemon)|^docker|migrate|useradd'
run_script prepare-mainnet.sh '' --site-only
[ "$CODE" = 0 ] && grep -q new $W/index.html && [ -e $W/assets/old-1a2b.js ]; ok "a second time does no harm" $?
served
echo mainnet >/tmp/nginx-refuses
run_script prepare-mainnet.sh '' --site-only
[ "$CODE" = 1 ] && of_before; ok "an nginx that refuses the files leaves the old site and the old files" $?
not_called "and is not reloaded" 'systemctl reload'
served
touch /tmp/nginx-stays
run_script prepare-mainnet.sh '' --site-only
[ "$CODE" = 1 ] && of_before; ok "with one that does not change over, the old ones are back" $?
served
rm $L0
echo mainnet >/tmp/nginx-refuses
run_script prepare-mainnet.sh '' --site-only
[ "$CODE" = 1 ] && [ ! -e $L0 ]; ok "a host that had no limits before has none after a refusal: the old locations do not know them" $?
rm /tmp/nginx-refuses
run_script prepare-mainnet.sh '' --site-only
[ "$CODE" = 0 ] && [ -s $L0 ]; ok "and gets them when nginx takes the files" $?
site_refuses() { # <what> <what it says>, after the change
  was=$(everything)
  run_script prepare-mainnet.sh '' --site-only
  [ "$CODE" = 1 ] && [ "$was" = "$(everything)" ]; ok "the site alone is refused, and nothing changes: $1" $?
  has "and it says why: $1" "MISSING  $2"
}
served
ln -sfn devnet /etc/nginx/closari/active
site_refuses "before the switch" "nginx serves mainnet"
served
touch /tmp/site-of-old-chain
site_refuses "a build that is not for Base" "that build is for Base"
served
echo "const f='0x2222222222222222222222222222222222222222'" >$R0/apps/site/dist/assets/a.js
site_refuses "a build for other contracts" "the site build for the deployed factory"
served
rm $R0/contracts/deployments/8453.json
site_refuses "no record" "the contracts' record"

# ---- pull mode: prepare keeps the folder's rights, and the switch says what is at stake
ready_host
groupadd -f closari-fetch
chgrp closari-fetch /var/backups/closari
chmod 2750 /var/backups/closari
sed -i 's/^BACKUP_TARGET=.*/BACKUP_TARGET=pull/' $E/backup.env
run_script prepare-mainnet.sh ''
[ "$(stat -c '%U:%G:%a' /var/backups/closari)" = root:closari-fetch:2750 ]; ok "prepare leaves the backup folder readable for the one who fetches" $?
run_script switch-to-mainnet.sh no
has "the switch says that the copies are on this disk only" "Last fetch: never."
has "and what is lost with it" "is lost for good: API keys"
mkdir -p /var/lib/closari-fetch/state
echo x >/var/lib/closari-fetch/state/last-fetch
run_script switch-to-mainnet.sh 8453
ok "and goes on with it" "$CODE"
has "with the time of the last fetch" "Last fetch: 20"
rm -r /var/lib/closari-fetch /var/backups/closari

# ---- before the contracts exist: everything but the site
fresh_host
checkout
mv $HERE/../../../contracts/deployments/8453.json /tmp/8453.json
rm -r $HERE/../../../apps/site/dist
run_script prepare-mainnet.sh ''
ok "prepare ends well before the contracts are deployed" "$CODE"
has "and says that the site comes later" "no contracts yet"
[ -s /etc/nginx/closari/mainnet/locations.conf ] && [ ! -e /var/www/closari-mainnet ]; ok "nginx's locations are there, the site is not" $?
run_script switch-to-mainnet.sh '' --dry-run
has "the switch names what the deploy brings" "MISSING  contracts/deployments/8453.json"

# ---- enter-secrets.sh
AGE=age1$(printf 'q%.0s' $(seq 58))
HOOK='https://hooks.test/services/T0k3n?x=1&y=2'
echo 204 >/tmp/hook-answers
run_script enter-secrets.sh "$HOOK"$'\n'"  $AGE "
ok "the webhook and the public key are taken" "$CODE"
for f in indexer api keeper; do [ "$(grep -c "^ALERT_WEBHOOK_URL_[A-Z]*=$HOOK\$" $E/$f.env)" = 2 ]; ok "both levels are in $f.env" $?; done
grep -qxF "BACKUP_ALERT_WEBHOOK_URL=$HOOK" $E/backup.env && grep -qx "BACKUP_AGE_RECIPIENT=$AGE" $E/backup.env; ok "and the backup has both" $?
[ "$(stat -c '%U:%G:%a' $E/backup.env)" = root:root:600 ] && [ "$(stat -c '%U:%G:%a' $E/keeper.env)" = root:root:600 ]; ok "owners and modes stay" $?
hasnt "the address is not shown" "T0k3n"
! grep -q T0k3n "$CALLS"; ok "nor in an argument" $?
[ "$(grep -c '^curl' "$CALLS")" = 1 ]; ok "one test message was sent" $?
sum=$(cat $E/*.env | md5sum)
run_script enter-secrets.sh $'\n'
[ "$CODE" = 0 ] && [ "$sum" = "$(cat $E/*.env | md5sum)" ] && [ ! -s "$CALLS" ]; ok "Enter alone changes nothing and sends nothing" $?
echo 404 >/tmp/hook-answers
run_script enter-secrets.sh 'https://hooks.test/services/other'
[ "$CODE" = 1 ] && [ "$sum" = "$(cat $E/*.env | md5sum)" ]; ok "a webhook that refuses the message is not saved" $?
for bad in 'http://hooks.test/x' 'https://hooks.test/a"b' 'hello'; do
  run_script enter-secrets.sh "$bad"
  [ "$CODE" = 1 ] && [ "$sum" = "$(cat $E/*.env | md5sum)" ] && [ ! -s "$CALLS" ]; ok "no webhook address: $bad" $?
done
for beat in https://hc-ping.com/0a1b-T0k3n https://HC-PING.com/x/keeper https://uptime.betterstack.com/api/v1/heartbeat/T0k3n \
  https://cronitor.link/p/k/x https://heartbeat.uptimerobot.com/m1-x https://kuma.test/api/push/T0k3n; do
  run_script enter-secrets.sh "$beat"
  [ "$CODE" = 1 ] && [ "$sum" = "$(cat $E/*.env | md5sum)" ] && [ ! -s "$CALLS" ]; ok "a heartbeat address is no webhook, and nothing is sent to it: ${beat:0:30}" $?
  has "and it says where it belongs" "HEARTBEAT address, which belongs to question 3 or 4"
  hasnt "without showing it" "T0k3n"
done
run_script enter-secrets.sh $'\n'
for n in 1 2 3 4 5; do has "question $n says which of the five it is" "== $n of 5"; done
run_script enter-secrets.sh $'\nAGE-SECRET-KEY-1ABCDEF'
[ "$CODE" = 1 ] && [ "$sum" = "$(cat $E/*.env | md5sum)" ]; ok "the private key is not taken" $?
has "and the person is told" "PRIVATE key"
hasnt "without showing it" "1ABCDEF"
run_script enter-secrets.sh $'\nage1pq1gvqv2fv3ef2cen4cw2d6'
[ "$CODE" = 1 ] && [ "$sum" = "$(cat $E/*.env | md5sum)" ]; ok "a post-quantum key is not taken" $?
has "and the person is told how to make the other kind" "age-keygen -pq=false"
BEAT=https://beat.test/ping
for f in indexer keeper; do ! grep -q '^HEARTBEAT_URL=' $E/$f.env; ok "$f.env needs no heartbeat" $?; done
run_script enter-secrets.sh $'\n\n'" $BEAT/1nd3xer?x=1&y=2 "$'\n'"$BEAT/k33per"
ok "both heartbeats are taken" "$CODE"
grep -qxF "HEARTBEAT_URL=$BEAT/1nd3xer?x=1&y=2" $E/indexer.env && grep -qxF "HEARTBEAT_URL=$BEAT/k33per" $E/keeper.env
ok "each service has its own" $?
! grep -q HEARTBEAT_URL $E/api.env; ok "the API has none" $?
[ ! -s "$CALLS" ]; ok "neither address was called: a signal now would only be missed later" $?
hasnt "the indexer's is not shown" "1nd3xer"
hasnt "nor the keeper's" "k33per"
[ "$(stat -c '%U:%G:%a' $E/indexer.env $E/keeper.env | sort -u)" = root:root:600 ]; ok "the files stay root's alone" $?
sum=$(cat $E/*.env | md5sum)
run_script enter-secrets.sh $'\n\n\n'
[ "$CODE" = 0 ] && [ "$sum" = "$(cat $E/*.env | md5sum)" ]; ok "Enter alone keeps them" $?
for bad in 'http://beat.test/x' 'beat.test/x' 'https://beat.test/a"b' 'https://u:p@beat.test/x'; do
  run_script enter-secrets.sh $'\n\n'"$bad"
  [ "$CODE" = 1 ] && [ "$sum" = "$(cat $E/*.env | md5sum)" ]; ok "no heartbeat address: $bad" $?
done
run_script enter-secrets.sh $'\n\n\n'"$BEAT/1nd3xer?x=1&y=2"
[ "$CODE" = 1 ] && [ "$sum" = "$(cat $E/*.env | md5sum)" ]; ok "one address for both is refused" $?
has "and the person is told why" "one of them could end unnoticed"
echo 204 >/tmp/hook-answers
run_script enter-secrets.sh "$BEAT/k33per"
[ "$CODE" = 1 ] && [ "$sum" = "$(cat $E/*.env | md5sum)" ] && [ ! -s "$CALLS" ]; ok "nor is an address that is saved as a heartbeat, whatever the service" $?
run_script enter-secrets.sh $'\n\n'"$HOOK"
[ "$CODE" = 1 ] && [ "$sum" = "$(cat $E/*.env | md5sum)" ]; ok "and the webhook is no heartbeat address" $?
has "with the way out" "answer question 1 anew"
# The registered node: tried before it is saved, for both services, and shown to nobody.
NODE="https://base-mainnet.g.test/v2/$SECRET"
for f in indexer keeper; do sed -i 's|^RPC_URL=.*|RPC_URL=https://base-rpc.publicnode.com|' $E/$f.env; done
apis=$(md5sum <$E/api.env)
run_script enter-secrets.sh "  $NODE " node
ok "the node's address is taken" "$CODE"
for f in indexer keeper; do [ "$(grep -c "^RPC_URL_SECONDARY=$NODE\$" $E/$f.env)" = 1 ]; ok "$f.env has it as the second node" $?; done
[ "$apis" = "$(md5sum <$E/api.env)" ]; ok "the API does not get it: visitors could use it up" $?
[ "$(cat /tmp/node-asked)" = "$NODE" ]; ok "the node was tried, with its address on stdin" $?
hasnt "the address is not shown" "$SECRET"
! grep -q "$SECRET" "$CALLS"; ok "nor in an argument" $?
hasnt "the word node asks for nothing else" "1 of 5"
[ "$(stat -c '%U:%G:%a' $E/indexer.env $E/keeper.env | sort -u)" = root:root:600 ]; ok "the files stay root's alone after it" $?
sum=$(cat $E/*.env | md5sum)
echo "it gives the event logs of 10000 blocks" >/tmp/node-lacks
run_script enter-secrets.sh "https://other.g.test/v2/$SECRET" node
[ "$CODE" = 1 ] && [ "$sum" = "$(cat $E/*.env | md5sum)" ]; ok "a node that lacks something is not saved" $?
has "it says what is missing" "MISSING  it gives the event logs"
hasnt "and not the address, whatever the failing program says" "$SECRET"
rm /tmp/node-lacks /tmp/node-asked
for bad in "http://a.test/v2/$SECRET" "https://a.test/v2/x y\"$SECRET" "https://u:$SECRET@a.test/" "https://robinhood-mainnet.g.test/v2/$SECRET" "https://BASE-RPC.publicnode.com/$SECRET" hello; do
  run_script enter-secrets.sh "$bad" node
  [ "$CODE" = 1 ] && [ "$sum" = "$(cat $E/*.env | md5sum)" ] && [ ! -e /tmp/node-asked ]; ok "refused, and nobody is asked: ${bad%%"$SECRET"*}" $?
  hasnt "without showing it" "$SECRET"
done
run_script enter-secrets.sh $'\n' node
[ "$CODE" = 0 ] && [ "$sum" = "$(cat $E/*.env | md5sum)" ]; ok "Enter alone keeps the node" $?
run_script enter-secrets.sh $'\n\n\n\n'"$NODE"
ok "among all questions it is the fifth" "$CODE"
[ -e /tmp/node-asked ]; ok "and is tried there too" $?
run_script enter-secrets.sh '' node "$NODE"
[ "$CODE" = 1 ] && ! [[ $OUT == *"$SECRET"* ]]; ok "an address behind the word node is refused" $?
run_script enter-secrets.sh '' "$HOOK"
[ "$CODE" = 1 ]; ok "an argument is refused: others could read it" $?

# ---- an empty key is named; no value is ever shown
fresh_host
checkout
run_script prepare-mainnet.sh ''
pw=$(cat $E/postgres/api)
backed_up
run_script switch-to-mainnet.sh 8453
[ "$CODE" = 1 ]; ok "empty keys are refused" $?
has "the empty keys are named" "LAUNCH_DATE"
hasnt "a password is not shown" "$pw"

# ---- each thing that must hold is checked: break it on a ready host, and the switch refuses before any change
refuses() {
  local what=$1 says=$2
  shift 2
  ready_host
  "$@"
  run_script switch-to-mainnet.sh 8453
  [ "$CODE" = 1 ]; ok "refused: $what" $?
  has "named: $what" "$says"
  not_called "unchanged: $what" '^(systemctl (enable|disable|reload)|docker (run|start|stop))'
  hasnt "no secret shown: $what" "$SECRET"
}
R=/opt/closari-mainnet/repo
refuses "no deployment" "8453.json" rm $R/contracts/deployments/8453.json
refuses "a deployment of Robinhood Chain" "no deployment of Robinhood Chain" cp $R/contracts/deployments/8453.json $R/contracts/deployments/4663.json
refuses "a record that says 4663" "a deployment on Base, with a factory" sed -i 's/"chainId": 8453/"chainId": 4663/' $R/contracts/deployments/8453.json
refuses "a node of Robinhood Chain" "keeper.env names nodes of Base, none of Robinhood Chain (change: RPC_URL_SECONDARY )" sed -i 's|^RPC_URL_SECONDARY=.*|RPC_URL_SECONDARY=https://rpc.mainnet.chain.robinhood.com|' $E/keeper.env
refuses "the API's node of Robinhood Chain" "api.env names nodes of Base" sed -i 's|^RPC_URL=.*|RPC_URL=https://robinhood-mainnet.g.test/v2/k|' $E/api.env
refuses "a keeper that sends through publicnode" "keeper.env sends through a node that knows its transactions (TX_RPC=secondary" sed -i '/^TX_RPC=/d; s|^RPC_URL=.*|RPC_URL=https://base-rpc.publicnode.com|' $E/keeper.env
refuses "publicnode as the second one" "keeper.env sends through a node" sed -i 's|^RPC_URL_SECONDARY=.*|RPC_URL_SECONDARY=https://BASE-RPC.publicnode.com/|' $E/keeper.env
refuses "a TX_RPC that means nothing" "keeper.env sends through a node" sed -i 's/^TX_RPC=.*/TX_RPC=both/' $E/keeper.env
refuses "a relayer that sends through publicnode" "api.env has such a node for the relayer" sed -i 's|^RPC_URL=.*|RPC_URL=https://base-rpc.publicnode.com|' $E/api.env
# The two nodes the other way round are fine, and so is an API that sends nothing.
ready_host
sed -i 's|^TX_RPC=.*|TX_RPC=primary|; s|^RPC_URL=.*|RPC_URL=https://node-a.test|; s|^RPC_URL_SECONDARY=.*|RPC_URL_SECONDARY=https://base-rpc.publicnode.com|' $E/keeper.env
sed -i 's|^RELAY_ENABLED=.*|RELAY_ENABLED=false|; s|^RPC_URL=.*|RPC_URL=https://base-rpc.publicnode.com|' $E/api.env
run_script switch-to-mainnet.sh '' --dry-run
hasnt "neither is refused" "MISSING"
refuses "Coinbase's tokens as TOKENS" "keeper.env has the views of the record as TOKENS" sed -i 's/^TOKENS=.*/TOKENS=0xb20000000000000000000078ee7ce2fE4908108C/' $E/keeper.env
refuses "core's list without a view" "packages/core/src/chain.ts" sed -i "s/\"${VIEWS[-1]}\"/null/" $R/packages/core/src/chain.ts
refuses "a keeper without the rule for left-out days" "keeper leaves out dividend payment days" rm $R/apps/keeper/src/keeper.ts
refuses "a site build of the old chain" "that build is for Base" touch /tmp/site-of-old-chain
refuses "a site that is not the checkout's" "the site and its headers are the checkout's build" sh -c 'echo more >>/var/www/closari-mainnet/index.html'
refuses "headers of another build" "the site and its headers are the checkout's build" sh -c 'echo more >>/etc/nginx/closari/mainnet/headers.conf'
refuses "local changes" "no local changes ( M apps/x.ts)" sh -c 'echo " M apps/x.ts" >/tmp/git-status'
refuses "a git that does not answer" "git does not answer" touch /tmp/git-silent
refuses "another Bun" ".bun-version" sh -c "echo 9.9.9 >$R/.bun-version"
refuses "a checkout others can write" "writable by nobody else" chmod o+w $R/apps
refuses "an env file that everybody reads" "keeper.env, root:root" chmod 644 $E/keeper.env
refuses "another factory" "api.env names the deployed factory" sed -i 's/^FACTORY_ADDRESS=.*/FACTORY_ADDRESS=0x2/' $E/api.env
refuses "another start block" "indexer.env starts at" sed -i 's/^START_BLOCK=.*/START_BLOCK=1/' $E/indexer.env
refuses "the devnet's RPC" "keeper.env has nothing of the devnet" sed -i 's|^RPC_URL=.*|RPC_URL=http://127.0.0.1:18545|' $E/keeper.env
refuses "the API's user in the docker group" "the user closari-api, without" sh -c 'groupadd -f docker; usermod -aG docker closari-api'
refuses "no country map" "a country map" rm $C/current
refuses "an old country map" "not older than 70 days" touch -d '80 days ago' $C/20261204T034000/v4.map
refuses "a map that gives a wrong country" "it knows the country" touch /tmp/country-wrong
refuses "a country map that nginx does not use" "closari-country.conf is this version's" rm /etc/nginx/conf.d/closari-country.conf
refuses "no limits for nginx" "closari-mainnet-limits.conf is this version's" rm /etc/nginx/conf.d/closari-mainnet-limits.conf
refuses "limits of another version" "closari-mainnet-limits.conf is this version's" sh -c 'echo more >>/etc/nginx/conf.d/closari-mainnet-limits.conf'
refuses "a country map that nobody renews" "the timer of the country map" sh -c "echo inactive >$SYS/closari-country.timer"
refuses "a geofence that lets an unknown country pass" "GEOFENCE_MODE=strict" sed -i 's/^GEOFENCE_MODE=.*/GEOFENCE_MODE=header/' $E/api.env
refuses "a deployment without a factory" "api.env names the deployed factory" sh -c "echo '{}' >$R/contracts/deployments/8453.json; sed -i 's/^FACTORY_ADDRESS=.*/FACTORY_ADDRESS=/' $E/api.env"
refuses "a deployment without a block" "keeper.env starts at" sh -c "echo '{}' >$R/contracts/deployments/8453.json; sed -i 's/^START_BLOCK=.*/START_BLOCK=/' $E/keeper.env"
refuses "a site built for another factory" "site build" sh -c 'echo x >/var/www/closari-mainnet/assets/a.js'
V=/etc/nginx/sites-available/closari
refuses "a vhost with locations of its own only" "active/locations.conf" sed -i '/locations.conf/d' $V
refuses "a vhost that has the include in a comment" "active/locations.conf" sed -i 's/^include/# include/' $V
refuses "a vhost with the devnet's headers" "active/headers.conf" sed -i 's|closari/active/headers.conf|snippets/closari-security.conf|' $V
refuses "a vhost with the devnet's site" "the root /etc/nginx/closari/active/site" sed -i 's|^root .*|root /var/www/closari;|' $V
refuses "a vhost that does not go with mainnet's files" "with mainnet's files is valid" touch /tmp/mainnet-clashes
refuses "no way back for nginx" "the way back" rm /etc/nginx/closari/devnet/locations.conf
refuses "a folder where the link should be" "active is a link" sh -c 'rm /etc/nginx/closari/active; mkdir /etc/nginx/closari/active'
refuses "a systemd that does not answer" "systemd says of every unit" touch /tmp/systemd-silent
refuses "a Docker that does not answer" "Docker" touch /tmp/docker-silent
refuses "no whole backup yet" "a whole backup of the mainnet database" rm /var/lib/closari-backup/last-success-weekly
refuses "a backup that does not go on" "the timers of the backup" sh -c "echo inactive >$SYS/closari-backup-weekly.timer"
refuses "a service without --check" "this build's keeper has a --check" sh -c "echo >$R/apps/keeper/src/main.ts"
refuses "a check that fails" "api --check passes" sh -c 'echo apps/api >/tmp/check-fails'

# ---- the database: the switch starts what it needs, and leaves it as it was when it does not go through
db() { cat /tmp/containers/closari-mainnet-postgres; }
stopped_db() { ready_host; echo false >/tmp/containers/closari-mainnet-postgres; }
stopped_db
run_script switch-to-mainnet.sh 31337
[ "$CODE" = 1 ] && [ "$(db)" = false ]; ok "a database that was stopped is stopped again when nobody confirms" $?
before "it answers before the checks run" "docker start closari-mainnet-postgres" "--check 8453"
before "and is stopped after them" "--check 8453" "docker stop closari-mainnet-postgres"
echo apps/api >/tmp/check-fails
run_script switch-to-mainnet.sh 8453
[ "$CODE" = 1 ] && [ "$(db)" = false ]; ok "the same when a check fails" $?
rm /tmp/check-fails
run_script switch-to-mainnet.sh 8453
[ "$CODE" = 0 ] && [ "$(db)" = true ]; ok "forward with a stopped database: it runs afterwards" $?
ready_host
run_script switch-to-mainnet.sh 31337
[ "$(db)" = true ]; ok "one that ran before goes on running" $?
stopped_db
mkdir /tmp/db-down
touch /tmp/db-down/closari-mainnet-postgres
run_script switch-to-mainnet.sh 8453
[ "$CODE" = 1 ] && [ "$(db)" = false ]; ok "one that does not answer ends the switch, and is stopped again" $?
not_called "without a check or a change" '--check 8453|^systemctl (enable|disable)'
stopped_db
touch /tmp/docker-vague
run_script switch-to-mainnet.sh 8453
[ "$CODE" = 1 ]; ok "no word from Docker about it ends the switch" $?
not_called "before anything starts" '^docker (start|stop)'

# ---- the backup's age: after days on the devnet the last one is old, and only the switch can make a new one
stopped_db
touch -d '3 days ago' /var/lib/closari-backup/last-success
run_script switch-to-mainnet.sh 8453
[ "$CODE" = 0 ]; ok "an old backup is made anew, and the switch goes through" $?
before "with the database up" "docker start closari-mainnet-postgres" "systemctl start closari-backup@nightly"
before "and before the devnet stops" "systemctl start closari-backup@nightly" "disable --now closari-devnet"
ready_host
run_script switch-to-mainnet.sh 8453
not_called "a fresh one is not made again" 'closari-backup@nightly'
stopped_db
touch -d '27 hours ago' /var/lib/closari-backup/last-success
touch /tmp/backup-fails
run_script switch-to-mainnet.sh 8453
[ "$CODE" = 1 ] && [ "$(db)" = false ]; ok "a backup that fails ends the switch" $?
has "and it says where to look" "journalctl -u closari-backup@nightly"
not_called "nothing else has changed" '^systemctl (enable|disable|reload)'

# ---- the checks run as the services do
ready_host
run_script switch-to-mainnet.sh 31337
[ "$CODE" = 1 ]; ok "another chain id stops the switch" $?
called "the check runs with the unit's user" "-p User=closari"
called "the check runs with the unit's env file" "-p EnvironmentFile=/etc/closari/keeper.env"
called "the check is told which chain" "apps/keeper/src/main.ts --check 8453"
called "the check runs with the unit's system call filter" "-p SystemCallFilter=~@privileged"
not_called "without the chain id nothing changes" '^(systemctl (enable|disable|reload)|docker (run|start|stop))'

# ---- the switch
run_script switch-to-mainnet.sh 8453
ok "the switch ends well" "$CODE"
before "the price mirror stops too" "disable --now closari-price-mirror" "disable --now closari-devnet"
before "the gateway stops before the devnet" "disable --now closari-testnet" "disable --now closari-devnet"
before "the devnet is down before mainnet starts" "disable --now closari-devnet" "enable --now closari-mainnet-indexer"
called "the devnet's database stops too" "docker stop closari-postgres"
before "the API answers before the keeper starts" "curl" "enable --now closari-mainnet-keeper"
before "nginx follows last" "enable --now closari-mainnet-keeper" "systemctl reload nginx"
[ "$(readlink /etc/nginx/closari/active)" = mainnet ]; ok "nginx serves mainnet" $?
[ "$(cat $SYS/otherproject)" = active ]; ok "another project's unit still runs" $?
not_called "nothing of another project is touched" 'otherproject'
grep -q 'server { }' /etc/nginx/sites-enabled/otherproject; ok "another project's vhost is as it was" $?
! grep -q closari-keeper /var/lib/closari-switch/devnet-units; ok "a unit that did not run is not remembered" $?
echo "LISTEN 0 512 127.0.0.1:18620 0.0.0.0:*" >/tmp/listening # mainnet's own API, by now
run_script switch-to-mainnet.sh 8453
ok "a second run ends well" "$CODE"
rm /tmp/listening
grep -q closari-devnet /var/lib/closari-switch/devnet-units; ok "it still knows what ran before the switch" $?

# ---- what a silent or half-stopped host does on the way
ready_host
mkdir -p /tmp/stays-up
touch /tmp/stays-up/closari-api
run_script switch-to-mainnet.sh 8453
[ "$CODE" = 1 ]; ok "a devnet service that does not stop ends the switch" $?
has "and it is named" "closari-api is still"
not_called "then mainnet does not start" 'enable --now closari-mainnet'
[ "$(readlink /etc/nginx/closari/active)" = devnet ]; ok "and nginx stays with the devnet" $?
ready_host
echo "LISTEN 0 512 127.0.0.1:18620 0.0.0.0:*" >/tmp/listening
run_script switch-to-mainnet.sh 8453
[ "$CODE" = 1 ]; ok "a port that somebody still holds ends the switch" $?
has "and it is named" "still listens on port 18620"
not_called "then mainnet does not start either" 'enable --now closari-mainnet'
ready_host
echo 31337 >/tmp/api-chain
run_script switch-to-mainnet.sh 8453
[ "$CODE" = 1 ]; ok "the devnet's API does not pass for mainnet's" $?
not_called "then no keeper starts and nginx is not switched" 'enable --now closari-mainnet-keeper|systemctl reload'

# ---- prepare keeps what is served when the new build is not whole
ready_host
rm /opt/closari-mainnet/repo/apps/site/dist/index.html
run_script prepare-mainnet.sh ''
[ "$CODE" = 1 ] && [ -s /var/www/closari-mainnet/index.html ]; ok "half a site build replaces nothing" $?
ready_host
echo "const f='0x2222222222222222222222222222222222222222'" >/opt/closari-mainnet/repo/apps/site/dist/assets/a.js
run_script prepare-mainnet.sh ''
[ "$CODE" = 1 ] && grep -q "$FACTORY" /var/www/closari-mainnet/assets/a.js; ok "nor does a build for other contracts" $?

# ---- the devnet's deploy script keeps off
ready_host
run_script switch-to-mainnet.sh 8453
OUT=$(PATH="$BIN:$PATH" bash "$SRC/../deploy.sh" example.invalid 2>&1)
CODE=$?
[ "$CODE" = 1 ]; ok "deploy.sh refuses while mainnet is set up" $?
has "and it names the way back" "switch-to-devnet.sh"
touch /tmp/systemd-silent
OUT=$(PATH="$BIN:$PATH" bash "$SRC/../deploy.sh" example.invalid 2>&1)
CODE=$?
[ "$CODE" = 1 ]; ok "deploy.sh refuses when systemd does not answer" $?
has "and says so" "systemd does not say"
rm /tmp/systemd-silent

# ---- the way back
run_script switch-to-devnet.sh 8453
[ "$CODE" = 1 ]; ok "the way back wants its own words" $?
run_script switch-to-devnet.sh "stop mainnet"
ok "the way back ends well" "$CODE"
before "mainnet stops before the devnet starts" "disable --now closari-mainnet-indexer" "enable --now closari-devnet"
before "the devnet starts before its indexer" "enable --now closari-devnet" "enable --now closari-indexer"
before "the gateway comes back too" "enable --now closari-devnet" "enable --now closari-testnet"
not_called "what did not run before stays off" 'enable --now closari-keeper'
[ "$(readlink /etc/nginx/closari/active)" = devnet ]; ok "nginx serves the devnet again" $?
ready_host
run_script switch-to-mainnet.sh 8453
rm /var/lib/closari-switch/devnet-units
run_script switch-to-devnet.sh "stop mainnet"
[ "$CODE" = 1 ] && [ "$(readlink /etc/nginx/closari/active)" = devnet ]; ok "without the list of what ran, nginx serves the devnet and the script says that this is not all" $?
has "and why" "devnet-units does not exist"
called "then the chain starts" "enable --now closari-devnet"
not_called "and no service that nobody can vouch for" 'enable --now closari-(keeper|price-mirror|api|testnet)'

# ---- the way back with everything that runs on the host today: the mirror before the keeper, and nothing forgotten
all_back() { # makes the host, with the keeper, switches to mainnet, applies what is given, and goes back
  ready_host
  echo active >"$SYS/closari-keeper"
  run_script switch-to-mainnet.sh 8453
  "$@"
  run_script switch-to-devnet.sh "stop mainnet"
}
all_back true
ok "the way back of a full devnet ends well" "$CODE"
for u in devnet indexer api price-mirror keeper mcp testnet; do has "it proves that closari-$u runs" "closari-$u runs"; done
before "the mirror starts before the keeper" "enable --now closari-price-mirror" "enable --now closari-keeper"
before "the keeper waits for the mirror's line" "journalctl" "enable --now closari-keeper"
before "the public gateway comes last" "enable --now closari-keeper" "enable --now closari-testnet"
before "nginx changes over when they are up" "enable --now closari-testnet" "systemctl reload nginx"
[ ! -e /var/lib/closari-switch/devnet-units ]; ok "the list is done with" $?
all_back touch /tmp/mirror-behind
[ "$CODE" = 1 ] && [ "$(readlink /etc/nginx/closari/active)" = devnet ]; ok "a mirror that is behind holds up the keeper, not the way back" $?
not_called "the keeper does not start" 'enable --now closari-keeper'
called "the others do" "enable --now closari-testnet"
has "it says when and how to start it" "systemctl enable --now closari-keeper"
[ -e /var/lib/closari-switch/devnet-units ]; ok "the list stays for a repeat" $?
rm /tmp/mirror-behind
run_script switch-to-devnet.sh "stop mainnet"
ok "the repeat ends well" "$CODE"
called "and starts the keeper" "enable --now closari-keeper"
all_back sh -c 'mkdir /tmp/fails; touch /tmp/fails/closari-indexer'
[ "$CODE" = 1 ]; ok "a unit that does not start is no success" $?
has "it is named" "closari-indexer, which did not start"
called "the others start all the same" "enable --now closari-testnet"
all_back sh -c 'mkdir /tmp/ends; touch /tmp/ends/closari-api'
has "one that ends at once is named too" "closari-api, which does not run"
all_back sh -c 'mkdir /tmp/db-down; touch /tmp/db-down/closari-postgres'
has "a devnet database that does not answer is named" "closari-postgres, which does not answer"
all_back sh -c 'echo 8453 >/tmp/api-chain'
has "an API of the wrong chain is named" "does not answer for chain 31337"

# ---- failures on the way
ready_host
touch /tmp/nginx-stays
run_script switch-to-mainnet.sh 8453
[ "$CODE" = 1 ] && [ "$(readlink /etc/nginx/closari/active)" = devnet ]; ok "an nginx that keeps its old configuration is no success, and the link goes back" $?
has "and it is said" "did not change over"
ready_host
echo mainnet >/tmp/nginx-refuses
run_script switch-to-mainnet.sh 8453
[ "$CODE" = 1 ] && [ "$(readlink /etc/nginx/closari/active)" = devnet ]; ok "when nginx refuses, the link goes back" $?
has "and the way back is named" "switch-to-devnet.sh"
not_called "nginx is not reloaded with a bad configuration" 'systemctl reload'
ready_host
touch /tmp/api-down
run_script switch-to-mainnet.sh 8453
[ "$CODE" = 1 ]; ok "an API that does not answer stops the switch" $?
not_called "then the keeper is not started and nginx not switched" 'enable --now closari-mainnet-keeper|systemctl reload'
has "the way back is named then too" "switch-to-devnet.sh"

echo "$passed passed, $failed failed"
[ "$failed" = 0 ]
