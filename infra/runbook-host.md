# Host runbook

What is done on the server for the launch. **Closari's mainnet is Base (chain 8453), and its coin is USDC**: since 25 December 2026, when nothing had been deployed on Robinhood Chain (4663) yet. The scripts refuse whatever is left of the old chain, and name it. The launch day is Monday 2026-12-28, with six stocks (NVDA, TSLA, AMZN, GOOGL, INTC and MSTR) at 2 USDC a market. **"The eve" is the day before the launch day,** as in the launch runbook: Sunday 2026-12-27. The contracts' side is `infra/runbook-launch.md`; the two meet at three points, **A**, **B** and **C**. How the parts work, and why, is in `infra/README.md`, "Mainnet on the shared host". The step numbers are the same there.

New York is UTC-5 on these days. `<host>` is the server as ssh knows it, `<domain>` the site's name. On the server, once for each terminal:

    H=/opt/closari-mainnet/repo/infra/shared-host/production

**Rules**

1. A step that does not print what stands under *Good* stops here until its row under [When a step fails](#when-a-step-fails) is done.
2. No key, webhook address or RPC address in a command, a chat or a screenshot. They are typed into an editor or into `enter-secrets.sh`.
3. `prepare-mainnet.sh`, `switch-to-mainnet.sh` and `switch-to-devnet.sh` have a `--dry-run` that changes nothing.

## What must be true before the site goes public

The order is fixed: **the contracts, then the views of the stocks, then the setup, then the services, and the site last.** `switch-to-mainnet.sh` does the last two in this order, and refuses while one of these is missing:

| | Who says so |
| --- | --- |
| The contracts and one view for each stock are on Base (`infra/runbook-launch.md`, steps 2 and 3) | `contracts/deployments/8453.json`, with `views` in it |
| `packages/core/src/chain.ts` has the same views. Without them neither the site nor the MCP server can tell which stock a market is on | the commit made after `launch:docs`; the switch compares the two |
| The keeper leaves out the days on which a stock's multiplier changes (`packages/core/src/calendar/left-out.ts`): dividend payment days, the eve of a split and its day | the switch looks for the rule in the keeper; **the launch says that its tests are green on this commit** |
| The amounts of ETH come from the rehearsal on Base, not from an estimate | step 5 stops there |

## When

| ET | UTC | What | Who |
| --- | --- | --- | --- |
| Before the eve | | Steps 1 to 6, beside the running test network. Not between 15:50 and 16:30 ET on a trading day: the test network settles then | host |
| after step 3 | | **A.** The addresses of the keeper and the relayer go into the launch manifest and to whoever sends the ETH | host → launch |
| by the evening before the eve | | ETH is in both wallets. The commit to launch is final and green | user, launch |
| Eve, after the deploy, the views and `launch:docs` | from 15:00 | **B.** The commit with `8453.json` and the views, and the site build, come to the host: step 7 | launch → host |
| Eve, after the money is in the pool | | Steps 8 to 10: the switch | host |
| Eve, after step 10 | | **C.** `"health":"ok"` lets the launch go on: the guardian resumes listing | host → launch |
| **Eve 20:00** | **Mon 01:00** | The feeds write again after the weekend. By 20:20 ET six markets are listed: [step 11](#11-the-eve-2000-et-the-opening-listing) | host watches |
| **08:30** | **13:30** | The last moment to list the launch day | |
| 09:30 | 14:30 | Trading ends | |
| 16:05 | 21:05 | The keeper settles: [step 12](#12-the-launch-day) | host watches |
| 21:30 | 02:30 | The nightly backup | |

**If the launch moves to another day than a Monday,** the opening listing comes at the bell of the eve, 16:00 ET (21:00 UTC).

## Before the eve, beside the test network

Before step 1: `free -m` shows at least 1,000 MB under "available", and `df -h /` at least 10 GB. Base makes five blocks a second, 432,000 a day, and the disk hardly notices: the indexer keeps the last 90,000 only (9,000 rows, 5 MB, however long it runs), and its log takes about 21 MB a day. The backups do not grow with the blocks either, only with trades. The mainnet database runs beside the test network's from step 3 on, with 512 MB at most.

### 1. The vhost takes its parts from one link

The vhost on the host is not the one in the repository:

| On the host | What that means here |
| --- | --- |
| `/etc/nginx/sites-enabled/closari` is a link to the file in `sites-available` | Edit the file, never the link. Copies go to the home folder: nginx would load one in `sites-enabled` too |
| The security headers are in `snippets/closari-security.conf`, included in four places | The devnet's `headers.conf` includes that snippet, so whoever changes it for the test network goes on as before. The four places take `active/headers.conf`: with the snippet, mainnet's pages would keep the test network's policy, and the browser would refuse the nodes of Base. The `Cache-Control` lines stay where they are |
| `location ^~ /testnet/` is in the vhost | It moves, and so do `/api/v1/stream`, `/api/` and, if it is there, `/mcp`. One that stays behind is there twice after the switch, and nginx refuses that |
| The zones are in `conf.d/closari-testnet-zones.conf` | They stay: a zone cannot stand inside a server block, and the way back needs them |
| `/opt/closari` is the test network | Nothing here writes to it. Mainnet is in `/opt/closari-mainnet` and `/var/www/closari-mainnet` |

Two new files in the home folder, and nothing else yet:

    V=/etc/nginx/sites-available/closari; N=/etc/nginx/closari
    sudo cp -a $V ~/closari.vhost.before && rm -f ~/locations.conf
    awk -v out="$HOME/locations.conf" -v N=$N '
      !d && /^[ \t]*location[^{]*\/(api|mcp|testnet)/ { d = 1; n = 0 }
      d { print > out; n += gsub(/\{/, "{") - gsub(/\}/, "}"); if (n <= 0) d = 0; next }
      $1 == "root" && $2 == "/var/www/closari;" { print "    root " N "/active/site;"; print "    include " N "/active/locations.conf;"; next }
      { gsub(/(\/etc\/nginx\/)?snippets\/closari-security\.conf/, N "/active/headers.conf"); print }' $V > ~/closari.vhost.new
    grep -E '^[[:space:]]*location' ~/locations.conf; echo; grep -nE '^[[:space:]]*(root|location|include .*closari)' ~/closari.vhost.new

*Good:* above the empty line `/api/v1/stream`, `/api/`, `/testnet/` and perhaps `/mcp`. Below it one `root .../active/site`, one `include .../active/locations.conf`, the site's own locations, and `include .../active/headers.conf` four times. *Otherwise* nothing has changed: correct the two files by hand. Then:

    sudo install -d $N/devnet && sudo ln -sfn /var/www/closari $N/devnet/site && sudo ln -sfn devnet $N/active
    echo 'include /etc/nginx/snippets/closari-security.conf;' | sudo tee $N/devnet/headers.conf
    sudo install -m 644 ~/locations.conf $N/devnet/locations.conf && sudo install -m 644 ~/closari.vhost.new $V
    sudo nginx -t && sudo systemctl reload nginx
    sudo nginx -T 2>/dev/null | grep -cE '^[^#]*map .*[$]closari_connection_upgrade'

*Good:* "test is successful" and, from the last line, `1`. With `0` the map that mainnet's locations use is missing: its line is in the head of `infra/shared-host/nginx-closari-api.conf`, and belongs into a file in `/etc/nginx/conf.d/`. From another computer everything is as before:

    curl -sI https://<domain>/ | grep -io 'connect-src[^;]*'               # the same as before step 1
    curl -s https://<domain>/api/v1/status | grep -o '"chainId":[0-9]*'    # "chainId":31337
    curl -s -o /dev/null -w '%{http_code}\n' -X POST https://<domain>/testnet/rpc -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}'   # 200

*Otherwise:* `sudo cp ~/closari.vhost.before /etc/nginx/sites-available/closari && sudo nginx -t && sudo systemctl reload nginx`. Do it at once, even when `nginx -t` failed and visitors see nothing: the next reload by anybody on this host would fail too.

### 2. The checkout

    sudo install -d -o "$USER" /opt/closari-mainnet /opt/closari-mainnet/bin
    git clone https://github.com/Closari-dev/Closari.git /opt/closari-mainnet/repo && cd /opt/closari-mainnet/repo && git checkout <commit> && bun install --frozen-lockfile --ignore-scripts
    install -m 755 "$(readlink -f "$(command -v bun)")" /opt/closari-mainnet/bin/bun && /opt/closari-mainnet/bin/bun --version

*Good:* the version that `.bun-version` names. The commit can still change until the eve: step 7 brings the final one.

### 3. Prepare, and point A

    sudo $H/prepare-mainnet.sh

*Good:* it ends with "== Done", says "no contracts yet: the site comes when this runs again", and prints two lines:

      keeper : 0x...
      relayer: 0x...

**Point A:** these two addresses go into the launch manifest and to whoever sends the ETH: 0.003 for the keeper, 0.001 for the relayer, **on Base** (both to be confirmed: step 5). The keys were made on the server, and nobody has to see them. It can be run again at any time: it keeps every key, password and setting that exists.

Then the country map, which mainnet's locations need. It fetches one file of 5 MB from db-ip.com (`infra/README.md`, "The country map"):

    sudo $H/country/update.sh && sudo systemctl enable --now closari-country.timer

*Good:* "every row gives its own country", six lines "ok", "memory:" with less than 100 MB, "test is successful", and ".../country/current -> 2026...". Unknown should be 0.00% of IPv4 and about 2% of the IPv6 rows. *Otherwise* it says why, and nginx is as before.

**The United States stay blocked.** Coinbase offers its stock tokens outside the United States only. `packages/core/src/geo/list.ts` has the country and its territories (US, PR, GU, VI, AS, MP, UM), the map tells them apart, and an address without a country counts as blocked (`GEOFENCE_MODE=strict`).

**On a host that was prepared for Robinhood Chain,** `prepare-mainnet.sh` names what is left of it ("CHANGE in ..."), and the switch refuses until it is gone. `prepare-mainnet.sh` never changes a setting that exists, except `FACTORY_ADDRESS`, `START_BLOCK` and `TOKENS`, which it takes from the deployment's record each time. After the checkout of step 2, once:

    sudo bash -euc '. /opt/closari-mainnet/repo/infra/shared-host/production/lib.sh
      for s in indexer keeper; do set_env $s RPC_URL https://base-rpc.publicnode.com; sed -i /^RESERVED_ALERT_BPS=/d $ENVS/$s.env; done
      set_env indexer RPC_ARCHIVE true; set_env indexer CONFIRMATIONS 10; set_env indexer REORG_WINDOW 9000; set_env indexer POLL_MS 2000
      set_env keeper TX_RPC secondary; set_env keeper TICK_SECONDS 15; set_env keeper MIN_BALANCE_WEI 1000000000000000; set_env keeper BOUNTY_CLAIM_MIN 500000
      set_env api RPC_URL https://mainnet.base.org; set_env api RPC_MAX_PER_SECOND 20; set_env api GEOFENCE_MODE strict
      set_env api RELAY_DAILY_GAS_WEI 500000000000000; set_env api RELAY_MIN_BALANCE_WEI 200000000000000
      set_env api RELAY_MIN_GROSS 150000; set_env api POOL_MIN_DEPOSIT 12000000'

It prints nothing. `RESERVED_ALERT_BPS` goes away: without it the services take the mark from the pool's own limit, and warn below 72 USDC. `RPC_URL_SECONDARY` of the indexer and the keeper is the registered node's, which its owner enters (step 4). The two gas keys stay, and so do their addresses: they are the same on every chain. ETH that was sent to them on another chain does not count here.

Now mainnet's locations are on the host. This tries nginx with them, where only this command sees it:

    sudo unshare -m sh -c 'N=/etc/nginx/closari; cp -a $N/mainnet /run/closari-try && cp $N/devnet/headers.conf /run/closari-try/ && mount --bind /run/closari-try $N/devnet && nginx -t'; sudo rm -r /run/closari-try

*Good:* "test is successful". *Otherwise* it names the line. "duplicate location" is one that step 1 left in the vhost, and "unknown ... variable" is the map of step 1 (`closari_connection_upgrade`) or the country map (`closari_country`).

### 4. The settings

Yours, with `sudoedit /etc/closari/<file>.env`:

| File | Key | Value |
| --- | --- | --- |
| `indexer`, `keeper` | `RPC_URL` | `https://base-rpc.publicnode.com`, already there. It must serve event logs, and Base's own public node serves none |
| `indexer`, `keeper` | `RPC_URL_SECONDARY` | the registered node, entered by its owner: below. To start without one: `https://mainnet.base.org` |
| `keeper` | `TX_RPC` | `secondary`, already there: its nonce, its sends and the receipts go through the second node, and through the first only when that one is silent. publicnode refuses to say anything about a transaction that it does not know yet |
| `api` | `RPC_URL` | `https://mainnet.base.org`, already there, **never the registered node**: visitors make the API read, and could use up what settling needs. What a refusal looks like: after ten seconds quotes and trade builds answer `UPSTREAM_RPC` (502), relays too, `/v1/status` says `headOld`, and markets, prices and history go on |
| `indexer` | `LAUNCH_DATE` | the manifest's `launchDate` |
| `indexer` | `TIMELOCK_FINAL_DELAY_BY` | the manifest's `finalDelayBy` |
| `mcp` | `MCP_ALLOWED_HOSTS` | `localhost,127.0.0.1,<domain>` |
| `backup` | `BACKUP_TARGET` | `<user>@<backup host>:./`. Without another host: nothing here, `allow-fetch.sh` writes `pull` in step 6 |

`FACTORY_ADDRESS`, `START_BLOCK` and `TOKENS` stay empty until step 7. `TOKENS` are the **views** of the stocks, Closari's own small contracts, not Coinbase's tokens: the factory calls the view the token. `prepare-mainnet.sh` writes them and shows each one beside Coinbase's token.

**The public nodes, from this host.** They limit each address, and nothing was measured from this one:

    cd /opt/closari-mainnet/repo && for n in https://base-rpc.publicnode.com https://mainnet.base.org; do echo $n; printf %s $n | /opt/closari-mainnet/bin/bun run infra/shared-host/production/try-node.ts; done
    RPC_URL=https://mainnet.base.org /opt/closari-mainnet/bin/bun run api:rpc-limit

*Good:* the first one is MISSING "it says null for a transaction that nobody has sent" and nothing else: that is why nothing is sent through it. The second one is MISSING the event logs and the 100 calls in one request, and nothing else: neither the API nor the sending needs them. The last command names a limit above 20 a second. *Otherwise* tell the launch before you go on: a node that refuses this host needs another one in its place.

**The registered node.** If the first node fails or changes its limits, nobody else serves the event logs: the keeper goes on settling and listing through `mainnet.base.org`, but finds no new traders to pay, and the site stands still. So its owner makes an account at a provider, an app for **Base mainnet** on a plan with event logs over at least 10,000 blocks (a free plan with 10 blocks will not do), and sets a monthly limit there. Then, in a terminal of their own:

    ssh -t <host> sudo /opt/closari-mainnet/repo/infra/shared-host/production/enter-secrets.sh node

It asks for the address, which stays invisible, and tries it: chain 8453, new blocks, 10,000 blocks of event logs with 10 addresses, old state, null for a transaction that nobody has sent, 100 calls in one request. *Good:* six times "ok", then "saved in indexer.env and keeper.env". *Otherwise* it names what is MISSING and saves nothing.

**To start without it,** and to change over later without losing data:

    sudo bash -euc '. /opt/closari-mainnet/repo/infra/shared-host/production/lib.sh; for s in indexer keeper; do set_env $s RPC_URL_SECONDARY https://mainnet.base.org; done'

Later the command above, and `sudo systemctl restart closari-mainnet-indexer closari-mainnet-keeper`, not between 15:50 and 16:30 ET.

**The heartbeats, before it (optional, and worth ten minutes).** Every alert comes from this host. If the indexer cannot start again, nobody watches the timelock, and only the API of the same host would say so. A service outside gets a signal once a minute and writes when it stops. Any service will do that takes a plain GET. [Healthchecks.io](https://healthchecks.io/pricing/) does it for free, for 20 checks. The user makes the account themselves, with a password of their own:

1. Two checks, one for the indexer and one for the keeper. For each: a period of 1 minute and a grace time of 5 minutes, so that a restart raises no alarm.
2. Under [Integrations](https://healthchecks.io/docs/configuring_notifications/), where the message goes: by email, and to something that makes a sound on the phone.
3. Each check has an address of its own (`https://hc-ping.com/...`). It is a secret: whoever has it can feign the signal.

Then the user's own terminal. It asks for the webhook's address, the public backup key, the two heartbeat addresses and, as the fifth, the registered node again. It shows none of them, and sends one test message to the webhook. Enter alone skips a question:

    ssh -t <host> sudo /opt/closari-mainnet/repo/infra/shared-host/production/enter-secrets.sh

*Good:* "took the test message, and the address is saved", then "saved" for the key and for each heartbeat address. **The user says that the message reached the phone, with a sound.** The heartbeats begin with the switch.

### 5. The wallets

**STOP until the rehearsal on Base has measured the gas.** 0.003 ETH for the keeper, 0.001 for the relayer, `MIN_BALANCE_WEI` and the two `RELAY_..._WEI` settings are estimates from tests with a mock coin. The launch says either "the amounts stay" or gives new ones; new ones go into `keeper.env` and `api.env` first. Then:

    for a in <keeper> <relayer>; do /opt/closari/toolchain/foundry/bin/cast balance --ether $a --rpc-url https://mainnet.base.org; done

*Good:* 0.003 and 0.001, or the new amounts, by the evening before the eve. Below `MIN_BALANCE_WEI` (0.001) for the keeper or `RELAY_MIN_BALANCE_WEI` (0.0002) for the relayer the services' own checks stop the switch.

### 6. The backup, and what is still missing

Setup once: `infra/README.md`, "Backups", steps 2 to 4 (the packages, the ssh key, the other host's own key). **Without another host that is always on,** the pull mode instead: `sudo apt install age`, and with the user's public key `closari_fetch.pub`:

    sudo /opt/closari-mainnet/repo/infra/backup/allow-fetch.sh < closari_fetch.pub

Then both kinds, and the timers:

    sudo systemctl start closari-backup@nightly && sudo systemctl start closari-backup@weekly && cat /var/lib/closari-backup/last-success
    sudo systemctl enable --now closari-backup-nightly.timer closari-backup-weekly.timer

*Good:* a line with the time, `closari-weekly-...dump.age` and its size. On the other host lie two files. In pull mode the user fetches them now (`infra/README.md`, "Backups"): "2 new; everything up to closari-... is in ...".

**Try the way back of a backup now**, while nothing depends on it. The user, on the computer with the private key: `age -d -i closari-backup.key <the weekly file> | head -c 5` prints `PGDMP` (on Windows in Git Bash). A line of `age` about a broken pipe after it is normal: `head` stops after five letters.

    sudo $H/switch-to-mainnet.sh --dry-run | grep MISSING

*Good:* exactly these seventeen lines, all of which step 7 brings. Anything else is missing now, such as a node of Robinhood Chain in a file, or a keeper that does not leave out payment days.

      MISSING  contracts/deployments/8453.json (the mainnet deploy wrote it)
      MISSING  it is a deployment on Base, with a factory
      MISSING  the record's views are the ones in packages/core/src/chain.ts (bun run launch:docs, and the commit after it)
      MISSING  the site build for Base in /var/www/closari-mainnet, with the deployed factory in it
      MISSING  the site and its headers are the checkout's build (prepare-mainnet.sh)
      MISSING  that build is for Base, with a view for every stock (bundle-check.mjs --mainnet)
      MISSING  nginx: /etc/nginx/closari/mainnet/headers.conf
      MISSING  nginx: the configuration with mainnet's files is valid
      MISSING  indexer.env has a value for every key (empty: FACTORY_ADDRESS START_BLOCK)
      MISSING  indexer.env names the deployed factory
      MISSING  indexer.env starts at the deployment's block
      MISSING  api.env has a value for every key (empty: FACTORY_ADDRESS)
      MISSING  api.env names the deployed factory
      MISSING  keeper.env has a value for every key (empty: FACTORY_ADDRESS START_BLOCK TOKENS)
      MISSING  keeper.env names the deployed factory
      MISSING  keeper.env starts at the deployment's block
      MISSING  keeper.env has the views of the record as TOKENS, not the stock tokens themselves
## The eve

### 7. Point B: the contracts' record and the site

The final commit is the one made after `launch:docs`: it has `contracts/deployments/8453.json` and the views in `packages/core/src/chain.ts`. It is not the commit that was deployed (`"commit"` in the record), which has neither: the services refuse a stock whose view core does not know, and the site cannot tell which stock a market is on. **So nothing is built or checked out before the six views stand in core.** On the server:

    cd /opt/closari-mainnet/repo && sudo git fetch origin && sudo git checkout <commit> && sudo /opt/closari-mainnet/bin/bun install --frozen-lockfile --ignore-scripts

On the computer that deployed, in a checkout of the same commit, after `launch:post-deploy`, `launch:views` and `launch:code` have passed. On Windows in Git Bash, not in PowerShell:

    git rev-parse HEAD && FACTORY=$(bun -e 'console.log(require("./contracts/deployments/8453.json").addresses.factory)'); echo $FACTORY
    VITE_CLOSARI_API_URL=https://<domain>/api VITE_CLOSARI_CHAIN_ID=8453 VITE_CLOSARI_RPC_URL=https://base-rpc.publicnode.com VITE_CLOSARI_RPC_FALLBACK_URL=https://mainnet.base.org VITE_CLOSARI_FACTORY=$FACTORY bun run site:build:live && node apps/site/verification/bundle-check.mjs --mainnet
    tar -cf ../closari-8453.tar apps/site/dist && sha256sum ../closari-8453.tar && scp ../closari-8453.tar <host>:

*Good:* the commit is the server's, the factory is the one that everybody has on paper, and the bundle check says "Base bundle ok" and not "NOT READY". Then on the server. The checkout is mainnet's, not `/opt/closari/repo`:

    sha256sum ~/closari-8453.tar
    cd /opt/closari-mainnet/repo && { [ ! -e apps/site/dist ] || sudo mv apps/site/dist apps/site/dist.$(date +%s); } && sudo tar -xf ~/closari-8453.tar --no-same-owner && sudo $H/prepare-mainnet.sh

*Good:* the same sum on both computers, "factory 0x..., block ..." with the same factory, six lines with a view and its token, and the two addresses of step 3 again. **The switch follows within days, not weeks:** at its opening run the indexer reads the state at the blocks since the deploy, and publicnode serves that for about a week back (the second node has more). **Compare each token with Coinbase's own list:** only the address says that a token is Coinbase's, name and symbol can be copied. No line "CHANGE in ...". The test network's site is untouched: this one is in `/var/www/closari-mainnet`.

### 8. Nothing is missing

    sudo $H/switch-to-mainnet.sh --dry-run | grep -c MISSING

*Good:* `0`. Then each service's own check, with its unit's user and limits, from this host and through its real nodes. The answer `no` ends it before anything changes:

    echo no | sudo $H/switch-to-mainnet.sh | grep -E '^  ok +[a-z]+ --check|MISSING'; sudo $H/switch-to-mainnet.sh --dry-run | grep -c MISSING

*Good:* "ok" for the checks of indexer, api, mcp and keeper, and `0` again. The line "STOP: not confirmed; nothing was changed" is the answer to the `no`. Only go on when the launch says that the pool has its money and listing is paused.

### 9. The switch

    sudo $H/switch-to-mainnet.sh

It starts the database, makes a backup if the last one is older than 26 hours, and runs each service's own check: settings, chain, contracts, database, wallets. Then it asks for the chain id: type `8453`. From there it takes about a minute, in which the site and the test network are away.

*Good:* "ok" before all four checks, "/etc/nginx/closari/active -> mainnet", "== Done".

*Otherwise:* before the chain id is typed nothing has changed, and it says what is missing. After it, it says "the switch did not finish": correct the cause and run it again, or go back with `sudo $H/switch-to-devnet.sh`. Neither touches the contracts. While listing is paused, there is no hurry.

### 10. Point C: the look from outside

From another computer, up to five minutes after the switch:

    curl -s https://<domain>/api/v1/status | head -c 40; echo                          # {"data":{"health":"ok","indexer":{"cursor
    curl -s https://<domain>/api/v1/status | grep -o '"chainId":[0-9]*'                 # "chainId":8453
    curl -s -o /dev/null -w '%{http_code}\n' https://<domain>/testnet/rpc               # 404
    curl -sI https://<domain>/ | grep -io 'connect-src[^;]*'                            # names base-rpc.publicnode.com and mainnet.base.org

And in a browser: the site has no banner of the test network, a wallet connects on Base, amounts are in USDC, and the pool page shows the opening amount.

The user looks at the outside service: both checks are up, with a signal less than two minutes old. That page is the only proof, because Healthchecks.io [answers 200 to a wrong address too](https://healthchecks.io/docs/http_api/). Without heartbeats, the services' own checks said "no heartbeat", which is no fault. After a switch back to the test network the signals stop: pause both checks there.

**Point C:** `"health":"ok"` goes to the launch, whose guardian now resumes listing. The user starts the uptime check: `https://<domain>/api/v1/status` contains `"health":"ok"`, asked every minute, or as often as the provider's plan allows (`infra/README.md`, "The check from outside").

### 11. The eve, 20:00 ET: the opening listing

20:00 ET on Sunday is 01:00 UTC on Monday. If listing is resumed later, the keeper lists within minutes of that.

    sudo journalctl -u closari-mainnet-keeper -o cat -f | grep -E 'feeds rest|listDay|poolTooSmall|"level":"error"'

*Good:* before the hour one line "the feeds rest, and the next listing waits for them", then for each stock "listDay retry" with `ReferenceStale` about every ten minutes, and no alert. By 20:20 ET six times "listDay sent". Then, from another computer, one market for each stock:

    curl -s 'https://<domain>/api/v1/markets?state=TRADING' | grep -o '"ticker":"[A-Z]*"' | sort | uniq -c      # 1 AMZN, 1 GOOGL, 1 INTC, 1 MSTR, 1 NVDA, 1 TSLA

*When the eve is a trading day,* at its bell instead: by 16:20 ET the six listings, without the lines before them.

*Otherwise:* the last moment is 08:30 ET (13:30 UTC) on the launch day. The keeper tries again every ten minutes at the latest, and what it says about the refusal is under [When a step fails](#when-a-step-fails).

### 12. The launch day

| ET | UTC | What to see |
| --- | --- | --- |
| 09:30 | 14:30 | The site takes no more trades |
| 16:05 to 16:20 | 21:05 to 21:20 | In the keeper's log: "settleClose sent" and "settle sent", six times each; "distribute sent" for every market with fees; six "sweep sent"; **only then** six "listDay sent" for the next day: both days at once would need 120 USDC in the pool |
| 16:10 | 21:10 | No alert `lateSettlement`. If it comes: anybody can settle until 18:00 ET (23:00 UTC), `infra/runbook-launch.md` |
| 21:30 | 02:30 | `cat /var/lib/closari-backup/last-success` shows the night's backup |

**Before every session, at 20:15 ET the evening before and at 06:30 ET: do the feeds write?** From any checkout:

    RPC_URL=https://base-rpc.publicnode.com bun run apps/keeper/scripts/feed-silence.ts

*Good:* "ok" for each stock. `SILENT` means no round since 15:45 ET of the last session (12:45 after an early close). If it stays so, the day ends without a price (`STALE`). Whoever sees that early can push the average that a void pays, with up to 1.7 USDC of the pool in each market. But silence alone proves nothing: a feed writes when the price is 0.5% away from its last round, or after 24 hours, and before that a quiet one looks the same.

So one rule decides, and not a judgement, because the guardian belongs to the team whose money is in the pool:

| | |
| --- | --- |
| **Price source** | The last trade that nasdaq.com shows for the stock, trades outside the session included. If that page gives none: finance.yahoo.com. No other source, and none chosen on the day |
| **Figure** | The two prices that the command names, 0.5% below and above the last round |
| **Outside them, or neither page gives a price** | The feed counts as stopped. The guardian voids **all** of this stock's open markets, whoever would gain by it |
| **On them or between them** | No void. Look again at 07:15 ET, which is the last look |
| **Time** | The void is executed by 08:00 ET. **None for this reason after 08:30 ET:** from then on its average takes in the hour in which it can be pushed most cheaply |

At 20:15 ET the answer may be "between them" and at 06:30 "outside": then it is a void. Write down every `SILENT` with its look: time, page, price, last round. For a void this is the published reason, in these words, and nothing is told to anybody before it is executed (`infra/runbook-launch.md`, "A void"):

    Feed of <stock> stopped: last round <price> at <time> ET, last trade on nasdaq.com <price> at <time> ET, more than 0.5% away; seen at <time> ET

There is no alert for this, because no rule could tell the two apart in time: `feedStale` comes only during the session, when trading has ended. **`SILENT` is normal on Base, and most of all in the evening.** In 98 sessions from August to 23 December 2026 at least one of the six was silent at 20:15 ET on 61 evenings, at 06:30 ET on 17 mornings and at 07:15 ET on 13. In the morning it was AMZN or GOOGL on about every twelfth, NVDA or TSLA hardly ever, and INTC or MSTR never. None of those days ended as `STALE`. So expect to look up a price on about one morning in six.

**Alerts that are expected**

- No alert, but on most days, about once a day with six stocks, a line "a market ended in its tie band and is void" in the keeper's log: a price ended so close to the strike that nobody can say on which side. That market is void and pays every share its opening price. Nothing is to be done.
- `timelockProposed` (critical), whenever the team changes a setting. Compare it with what was announced.
- `balance` (critical), when the keeper's wallet is down to `MIN_BALANCE_WEI` (0.001 ETH): it goes on settling, sweeping and listing, and pays no claims until somebody sends ETH **on Base**. To be measured: by our tests a day with six markets costs 0.000061 ETH at Base's usual price, and 0.0006 on an expensive day, so 0.003 ETH reach this alert after 25 to 33 usual days, or after 2 or 3 expensive ones. Settling then goes on for another 16 usual days, or one and a half expensive ones. Each claim it pays is at least 0.10 USDC (`CLAIM_MIN`).
- `balance:queue` (critical): the withdrawals that wait for this evening will cost more gas money than the keeper has for them. **Send 0.002 ETH to the keeper before 16:00 ET**, and at the latest before 08:30 ET the next morning: until they are paid out no day can be listed. Settling is safe all the same, the queue never takes the last half of `MIN_BALANCE_WEI` (0.0005 ETH).
- `rpcDown:primary`, `logSyncFailed` or `tickFailed`: the first node (`base-rpc.publicnode.com`) refuses this host or is away. Money is not at risk, and claims by hand go on. With a registered node as the second one, most goes on through it; without it nobody finds new trades until the first is back. If it lasts: another node with event logs into `RPC_URL` of `indexer.env` and `keeper.env`, tried with `try-node.ts` before (step 4), and both restarted.
- `multiplierChanged` (critical): a stock's multiplier rose or fell after its day was listed, on Base at once and unannounced. The day is void and pays the opening prices. The alert says what to do: usually a payment day is missing in `left-out.ts`.
- `stockTouched` (critical): a stock was paused or its multiplier changed between its listing and its settlement, also when it was undone. Before 9:30 ET the guardian can still void the day.
- `leftOutOpen`, once a week for NVDA and GOOGL from the opening day on: their next payment day is not announced yet. **It is no fault.** It says where to look: "Every month" below.
- `stepListEnds`, once a day from 14 days before a stock's dates run out (INTC: from 2027-01-06), and `stepListEnded` (critical) after it: "Every month" below.
- `chainLate` and `chainVeryLate` (critical): the chain's own time is behind real time. From 20 seconds on the API gives no quotes and no relays (`CHAIN_TIME_LATE`). `serverClock`: this host's clock is wrong, `timedatectl` says whether its time service runs.
- `daySkipNeeded` (warn): a day on the list of left-out days is near. Our keeper does not list it, but anybody else can: the guardian skips it (`infra/runbook-launch.md`, "Days to leave out").
- `depositCapSet` (warn), when the cap of the pool was changed through the timelock, and `depositsClosed` (critical, once), when the guardian closed the way in. Was it the team? If not, somebody else has a key.
- `poolTooSmall` (critical), in an evening after some weeks: a market finds no room in the pool. Below 60 USDC not every stock can be listed, below 40 none. Better before that: below 72 USDC one more bad day would do it. Top it up to 100 USDC the same evening (`infra/runbook-launch.md`, "The pool's level"); the keeper lists within ten minutes.

Everything else has a row in `infra/README.md`, "Alerts".

**Other people's money is in the pool** as soon as the proposal that opens it has been executed (`infra/runbook-launch.md`). Then anybody can deposit, up to 10,000 USDC for the whole pool.

- **Way in:** the guardian closes it at once with `launch:batch --close-deposits` (`infra/runbook-launch.md`), for example when a bug is suspected. A proposal that sets the cap and still waits in the timelock would open it again when it is executed. The tool puts its cancellation into the same file, or says that it needs a second one: sign that one too.
- **Way out:** nobody can close it, and nobody on this host has to do anything for `withdrawInstant` (0.25% fee, any amount that the free money of the pool covers; when all markets are swept that is all of it, less what the queue waits for). A queued withdrawal (from 10 USDC on, no fee) is paid by the keeper in the evening after the last sweep, before it lists the next day: in its log "processQueue sent". If the keeper stands still, anybody can call `processQueue` on the pool.
- **1,000 withdrawals in one evening** are about 0.0003 ETH and some minutes at the usual price, and 0.003 on an expensive day (to be measured): then the whole wallet. `balance:queue` says so before.
- **If the pool falls below 72 USDC** because others have left, the treasury's deposit is never limited by the cap.

**Nobody else does the keeper's work.** The bounties of the opening weeks (0.02, 0.01 and 0.01 USDC) do not pay an outsider for the gas and the trouble. If the keeper stops, nobody lists the next day, and nobody may settle this one: after 2 hours it can only be voided. So `lateSettlement`, `nextDayUnlisted` and a silent heartbeat are a matter of minutes, not of the next morning. By hand, from any account with a little ETH: `settleClose` and `listDay`, `infra/runbook-launch.md`.

## Every month

One look on the first trading day of the month. The bounty fund has no alert, and the one for the trading days comes too late: these two depend on this look.

| What | How much, or by when | How |
| --- | --- | --- |
| **ETH for the keeper**, on Base | 0.002 ETH a month (0.004 for two months). Without it `balance` comes after 25 to 33 usual days | From any wallet to the keeper's address. Balance: step 5 |
| **ETH for the relayer**, on Base | 0.001 ETH are about 400 trades | The same |
| **The bounty fund** | 5 USDC, about 20 trading days of six stocks (0.24 USDC a day). An empty one stops nothing of ours: the keeper works without a bounty | `bun run launch:pool` names the day on which it runs out. `launch:batch --bounties`, signed by the treasury (`infra/runbook-launch.md`, step 5) |
| **The dates to look up**, on each company's own page | Before these run out: INTC 2027-01-20, AMZN, GOOGL and MSTR 2027-01-26, TSLA 2027-01-29, NVDA 2027-02-26. And the next payment day of NVDA and GOOGL, as soon as it is announced | `infra/runbook-launch.md`, "Days to leave out": `left-out.ts` and `steps.ts`, a commit, "An update while mainnet runs", and the guardian's `--skip` |
| **The backups** | The last fetch is not older than a few days, and one file can be opened | `infra/README.md`, "Backups" |
| **The trading days on the chain** | They end on **2027-03-31**. The owner proposes the next quarter **by 2027-03-15**: a change waits 48 hours, and the keeper's `calendar` alert comes only the day before | Through the timelock, with the launch tools. No market can be listed for a day that is missing |

## The way back

    sudo $H/switch-to-devnet.sh        # asks for: stop mainnet

*Good:* "... runs" for everything that ran before, the price mirror before the keeper, and "== Done". What is not back is named, and running it again starts it.

Before the opening listing this costs nothing. **After it, open positions stay on Base without a keeper of ours:** start the spare keeper on another computer before, or somebody has to settle by hand each day before 18:00 ET. The data of both networks stays, and `switch-to-mainnet.sh` goes on from there.

After more than an hour without the test network its chain is behind the clock: `infra/README.md`, "Devnet clock".

## An update while mainnet runs

In this order, because the migrations can take rights away that an older API still uses:

    sudo systemctl stop closari-mainnet-api closari-mainnet-mcp
    cd /opt/closari-mainnet/repo && sudo git fetch origin && sudo git checkout <commit> && sudo /opt/closari-mainnet/bin/bun install --frozen-lockfile --ignore-scripts
    sudo $H/prepare-mainnet.sh
    sudo install -m 644 $H/closari-mainnet-*.service /etc/systemd/system/ && sudo systemctl daemon-reload
    sudo systemctl restart closari-mainnet-indexer && sudo systemctl start closari-mainnet-api closari-mainnet-mcp && sudo systemctl restart closari-mainnet-keeper

*Good:* `prepare-mainnet.sh` ends with "== Done" (it refuses while the API runs), and `/api/v1/status` starts with `"health":"ok"` within five minutes. Not between 15:50 and 16:30 ET on a trading day: the keeper settles then.

**A change of the site alone** stops nothing. With the site build of the new commit as in step 7, and instead of the lines above:

    cd /opt/closari-mainnet/repo && sudo git fetch origin && sudo git checkout <commit> && sudo $H/prepare-mainnet.sh --site-only

It changes the site, its headers and nginx's locations and limits, and nothing else. When nginx refuses them, the old ones stay. Pages that are open go on with the parts of their own build. It is enough only when no service's code has changed. One whose code has changed needs `sudo systemctl restart closari-mainnet-<name>` after it. A change of the database, a unit or a setting needs the whole order above.

**When a stock is added** (PLTR in January, `infra/runbook-launch.md`, step 8): the same, with the commit made after `launch:docs` and a new site build as in step 7. `prepare-mainnet.sh` then writes the new view into `TOKENS`. Do it before the owner's change takes effect: a stock that is on the list and missing in `TOKENS` is not listed by our keeper.

## When a step fails

| Step | What you see | What to do |
| --- | --- | --- |
| 1 | `nginx -t` fails | Nothing has changed for visitors. Read the line it names, or put the copy back |
| 3 | "KEEPER_PRIVATE_KEY in keeper.env is not a private key" | Somebody wrote into the line. Empty it (`KEEPER_PRIVATE_KEY=`) and run it again: it makes a new key, with a new address for point A |
| 4 | "did not take the test message" | The webhook's address is wrong or was deleted. Make a new one in the channel |
| 4 | "has this address already" | The indexer and the keeper need an address each. Copy the other check's |
| 6 | The backup fails | `sudo journalctl -u closari-backup@nightly -n 30 -o cat` names the step. "copying": the other host, its ssh key or `known_hosts` |
| 6 or 8 | "the site's vhost includes ..." or "has the root ..." is MISSING | Somebody has changed the vhost since step 1. Do step 1 again from the vhost as it is now |
| 7 | The two sums differ | Do not go on. Send it again |
| 4 | `enter-secrets.sh node`: "10000 blocks and 10 addresses" is MISSING | The plan allows too few blocks for event logs. Free plans often allow 10, which is two seconds of Base |
| 4 | `enter-secrets.sh node`: "it is a node of Base" is MISSING | The app is for another network, or the address is not whole. If all six are MISSING, nobody answers at that address |
| 4 | `enter-secrets.sh node`: "it says null for a transaction that nobody has sent" is MISSING | The keeper sends through this node, and would not learn what became of a transaction. Another provider |
| 7 or 8 | "the record's views are the ones in packages/core/src/chain.ts" is MISSING | The checkout is the commit that was deployed. It has to be the one after `launch:docs` |
| 7 or 8 | "that build is for Base, with a view for every stock" is MISSING | The build was made before `launch:docs`, or without the variables of step 7. `node apps/site/verification/bundle-check.mjs --mainnet` on the computer that built says which |
| 7 or 8 | "no deployment of Robinhood Chain" is MISSING | `contracts/deployments/4663.json` lies in the checkout. Nothing of ours was ever deployed there: ask where it came from, then take it away |
| 8 | "... names nodes of Base, none of Robinhood Chain (change: ...)" is MISSING | The settings that it names, in that file: the block in step 3, and step 4 |
| 8 | "keeper.env has the views of the record as TOKENS" is MISSING | Run `prepare-mainnet.sh` again: it writes them |
| 9 or a restart | A unit does not start, and its log says "NOT STARTED, Closari runs on Base (8453)" | The line names the setting or the file. This check reads local files only: no provider can cause it |
| 8 | "the configuration with mainnet's files is valid" is MISSING | `sudo unshare -m sh -c 'mount --bind /etc/nginx/closari/mainnet /etc/nginx/closari/devnet && nginx -t'` names the line |
| 7 | "the site build for the deployed factory" is MISSING | The build was made for another factory: `echo $FACTORY` and build again |
| 8 | "the checkout has no local changes (...)" | It names the files. Look at `sudo git -C /opt/closari-mainnet/repo diff`, then `sudo git -C /opt/closari-mainnet/repo checkout -- <file>` |
| 9 | "its newest block is ... s old" | That RPC stands still. Another provider into the settings |
| 9 | "it holds ... ETH and needs ..." | Point A: the ETH is not there yet |
| 8 | "keeper.env sends through a node ..." or "api.env has such a node ..." is MISSING | `TX_RPC=secondary` is not in `keeper.env`, or `base-rpc.publicnode.com` stands where transactions are sent: the block in step 3 |
| 9 | A check says "no receipts" | The node that sends does not answer for an unknown transaction: as in the row above, or a provider that does the same |
| 9 | "... stands for NVDA, whose view is ... in LAUNCH_STOCKS", or "is not the hub's view" | Core and the deployment do not agree, or the checkout is older than `launch:docs`: step 7 with the right commit |
| 9 | "RPC_ARCHIVE is true, but no RPC serves old state" | Neither node of the indexer keeps it. `RPC_URL_SECONDARY` has to |
| 9 | "eth_getLogs over ... blocks is refused" | `RPC_URL` serves no event logs, or too few blocks. `mainnet.base.org` serves none, so it can only be the second one |
| 9 | "it is of chain 31337" or "of factory 0x..." | The database was filled from another deployment: `sudo $PWD/infra/shared-host/with-env.sh /etc/closari/indexer.env /opt/closari-mainnet/bin/bun run apps/indexer/src/main.ts --reset`, in the checkout |
| 9 | "somebody still listens on port 18620" | A service that was started by hand: `sudo ss -ltnp 'sport = :18620'` names it |
| 10 | `health` is `noAssets` | The setup of the contracts has not run, or `START_BLOCK` is after it |
| 10 | `health` is `monitorStale` after five minutes | `sudo journalctl -u closari-mainnet-indexer -n 50 -o cat` |
| 10 | `health` is `headOld` or `indexOld` | The primary RPC stands still, or the indexer does not get on: its log |
| 10 | A check of the outside service gets no signal | `sudo journalctl -u closari-mainnet-indexer -u closari-mainnet-keeper -o cat \| grep heartbeat`. No line: the address is another one than the check's, or it was never entered (step 4 again, then restart the two) |
| Any time | The outside service writes that a check is down | `sudo systemctl status closari-mainnet-indexer closari-mainnet-keeper`, then the log of the one that is named. Until the indexer runs again nobody watches the timelock: look at its proposals in the explorer |
| 11 | `TooEarly` | The bell of the eve has not rung. The keeper tries again by itself |
| 11 | `ReferenceStale` after 20:20 ET on a Sunday | The feeds have not written yet. Wait; after an hour look at the feed in the explorer |
| 11 | `ListingIsPaused` | The guardian has not resumed listing |
| 11 | `poolTooSmall` | The pool holds less than planned: `infra/runbook-launch.md`, step 5 |
| 12, every evening | One stock does not settle (`noDayFinal` at 16:07 ET, which names it and the reason, then `lateSettlement`), and no "listDay" comes for any stock | That is the contracts' rule: while a market in which somebody has traded is not swept, nobody can list a day, for no stock. The keeper goes on settling and says nothing about the listing. Until 18:00 ET anybody can settle the stock by hand, if its feed has a round for the bell (`infra/runbook-launch.md`). After 18:00 ET, two hours after the bell, anybody can void the day, and the keeper does it by itself, sweeps, and lists the next day of every stock. Look at 18:15 ET: "voidExpired sent", then "listDay sent" for each stock. From 18:30 ET on it tries the listing in any case, and "listDay retry" names what is in the way. The last moment is 08:30 ET |
| 12 | A unit restarts again and again | `sudo journalctl -u closari-mainnet-<name> -n 50 -o cat`. A setting that was changed takes effect with `sudo systemctl restart closari-mainnet-<name>` |
