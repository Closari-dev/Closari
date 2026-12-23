# Host runbook

What is done on the server for the launch on Monday 2026-12-28. The contracts' side is `infra/runbook-launch.md`; the two meet at three points, **A**, **B** and **C**. How the parts work, and why, is in `infra/README.md`, "Mainnet on the shared host". The step numbers are the same there.

New York is UTC-5 on these days. `<host>` is the server as ssh knows it, `<domain>` the site's name. On the server, once for each terminal:

    H=/opt/closari-mainnet/repo/infra/shared-host/production

**Rules**

1. A step that does not print what stands under *Good* stops here until its row under [When a step fails](#when-a-step-fails) is done.
2. No key, webhook address or RPC address in a command, a chat or a screenshot. They are typed into an editor or into `enter-secrets.sh`.
3. `prepare-mainnet.sh`, `switch-to-mainnet.sh` and `switch-to-devnet.sh` have a `--dry-run` that changes nothing.

## When

| ET | UTC | What | Who |
| --- | --- | --- | --- |
| Thu 24 or Fri 25 | | Steps 1 to 6, beside the running test network. Not on Thursday 12:55 to 15:30 ET (17:55 to 20:30 UTC): the test network settles its early close | host |
| after step 3 | | **A.** The addresses of the keeper and the relayer go into the launch manifest and to whoever sends the ETH | host → launch |
| by Sat 26 evening | | ETH is in both wallets. The commit to launch is final and green | user, launch |
| Sun 27, after the deploy is checked | after 15:00 | **B.** `4663.json` and the site build come to the host: step 7 | launch → host |
| Sun, after the money is in the pool | | Steps 8 to 10: the switch | host |
| Sun, after step 10 | | **C.** `"health":"ok"` lets the launch go on: the guardian resumes listing | host → launch |
| **Sun 20:00** | **Mon 01:00** | The feeds write again. By 20:20 ET nine markets are listed: [step 11](#11-sunday-2000-et-the-opening-listing) | host watches |
| **Mon 08:30** | **Mon 13:30** | The last moment to list Monday | |
| Mon 09:30 | Mon 14:30 | Trading ends | |
| Mon 16:05 | Mon 21:05 | The keeper settles: [step 12](#12-monday) | host watches |
| Mon 21:30 | Tue 02:30 | The nightly backup | |

## Thursday or Friday, beside the test network

Before step 1: `free -m` shows at least 1,000 MB under "available", and `df -h /` at least 10 GB. The mainnet database runs beside the test network's from step 3 on, with 512 MB at most.

### 1. The vhost takes its parts from one link

    sudo cp -a /etc/nginx/sites-available/closari ~/closari.vhost.$(date +%s)
    sudo install -d /etc/nginx/closari/devnet && sudo ln -sfn /var/www/closari /etc/nginx/closari/devnet/site

Then, in an editor and by hand:

- `/etc/nginx/closari/devnet/locations.conf`: the `/api/`, `/mcp` and `/testnet/` locations, moved out of the vhost.
- `/etc/nginx/closari/devnet/headers.conf`: the `add_header` lines that the vhost's locations repeat.
- The vhost: `root /etc/nginx/closari/active/site;`, once `include /etc/nginx/closari/active/locations.conf;`, and in every location of its own `include /etc/nginx/closari/active/headers.conf;`.

      sudo ln -s devnet /etc/nginx/closari/active && sudo nginx -t && sudo systemctl reload nginx

*Good:* "test is successful", and from another computer everything is as before:

    curl -sI https://<domain>/ | grep -ic content-security-policy          # 1
    curl -s https://<domain>/api/v1/status | grep -o '"chainId":[0-9]*'    # "chainId":31337
    curl -s -o /dev/null -w '%{http_code}\n' -X POST https://<domain>/testnet/rpc -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}'   # 200

*Otherwise:* put the copy from the home folder back over the vhost, `sudo nginx -t && sudo systemctl reload nginx`.

### 2. The checkout

    sudo install -d -o "$USER" /opt/closari-mainnet /opt/closari-mainnet/bin
    git clone https://github.com/Closari-dev/Closari.git /opt/closari-mainnet/repo && cd /opt/closari-mainnet/repo && git checkout <commit> && bun install --frozen-lockfile
    install -m 755 "$(readlink -f "$(command -v bun)")" /opt/closari-mainnet/bin/bun && /opt/closari-mainnet/bin/bun --version

*Good:* the version that `.bun-version` names. The commit can still change until Saturday: step 7 brings the final one.

### 3. Prepare, and point A

    sudo $H/prepare-mainnet.sh

*Good:* it ends with "== Done", says "no contracts yet: the site comes when this runs again", and prints two lines:

      keeper : 0x...
      relayer: 0x...

**Point A:** these two addresses go into the launch manifest and to whoever sends the ETH: 0.1 for the keeper, 0.01 for the relayer. The keys were made on the server, and nobody has to see them. It can be run again at any time: it keeps every key, password and setting that exists.

### 4. The settings

Yours, with `sudoedit /etc/closari/<file>.env`:

| File | Key | Value |
| --- | --- | --- |
| `indexer`, `api`, `keeper` | `RPC_URL` | the archive RPC |
| `indexer`, `keeper` | `RPC_URL_SECONDARY` | the chain's public RPC: another provider, so that they do not fail together |
| `indexer` | `CONFIRMATIONS`, `REORG_WINDOW` | from the measurement of chain 4663 |
| `indexer` | `LAUNCH_DATE` | `2026-12-28` |
| `indexer` | `TIMELOCK_FINAL_DELAY_BY` | the manifest's `finalDelayBy` |
| `mcp` | `MCP_ALLOWED_HOSTS` | `localhost,127.0.0.1,<domain>` |
| `backup` | `BACKUP_TARGET` | `<user>@<backup host>:./` |

`FACTORY_ADDRESS` and `START_BLOCK` stay empty until step 7. `TOKENS` in `keeper.env` names NVDA, TSLA and PLTR. It must always equal the stocks on the allow-list: a stock that is listed there and missing here is never listed by our keeper, and can hold up the others.

The user's, in a terminal of their own. It asks for the webhook's address and for the public backup key, shows neither, and sends one test message:

    ssh -t <host> sudo /opt/closari-mainnet/repo/infra/shared-host/production/enter-secrets.sh

*Good:* "took the test message, and the address is saved", then "saved". **The user says that the message reached the phone, with a sound.**

### 5. The wallets

    for a in <keeper> <relayer>; do /opt/closari/toolchain/foundry/bin/cast balance --ether $a --rpc-url <public RPC>; done

*Good:* 0.1 and 0.01, by Saturday evening. With less than 0.05 the keeper's own check stops the switch.

### 6. The backup, and what is still missing

Setup once: `infra/README.md`, "Backups", steps 2 to 4 (the packages, the ssh key, the other host's own key). Then both kinds, and the timers:

    sudo systemctl start closari-backup@nightly && sudo systemctl start closari-backup@weekly && cat /var/lib/closari-backup/last-success
    sudo systemctl enable --now closari-backup-nightly.timer closari-backup-weekly.timer

*Good:* a line with the time, `closari-weekly-...dump.age` and its size. On the other host lie two files.

**Try the way back of a backup now**, while nothing depends on it. The user, on the computer with the private key: `age -d -i closari-backup.key <the weekly file> | head -c 5` prints `PGDMP`.

    sudo $H/switch-to-mainnet.sh --dry-run | grep MISSING

*Good:* exactly these eleven lines, all of which step 7 brings. Anything else is missing now.

      MISSING  contracts/deployments/4663.json (the mainnet deploy wrote it)
      MISSING  the site build for chain 4663 in /var/www/closari-mainnet, with the deployed factory in it
      MISSING  nginx: /etc/nginx/closari/mainnet/headers.conf
      MISSING  indexer.env has a value for every key (empty: FACTORY_ADDRESS START_BLOCK)
      MISSING  indexer.env names the deployed factory
      MISSING  indexer.env starts at the deployment's block
      MISSING  api.env has a value for every key (empty: FACTORY_ADDRESS)
      MISSING  api.env names the deployed factory
      MISSING  keeper.env has a value for every key (empty: FACTORY_ADDRESS START_BLOCK)
      MISSING  keeper.env names the deployed factory
      MISSING  keeper.env starts at the deployment's block

## Sunday

### 7. Point B: the contracts' record and the site

On the server, when the final commit is another one than in step 2:

    cd /opt/closari-mainnet/repo && sudo git fetch origin && sudo git checkout <commit> && sudo /opt/closari-mainnet/bin/bun install --frozen-lockfile

On the computer that deployed, in its checkout, after `launch:post-deploy` and `launch:code` have passed:

    FACTORY=$(bun -e 'console.log(require("./contracts/deployments/4663.json").addresses.factory)'); echo $FACTORY
    VITE_CLOSARI_API_URL=https://<domain>/api VITE_CLOSARI_CHAIN_ID=4663 VITE_CLOSARI_RPC_URL=<public RPC> VITE_CLOSARI_FACTORY=$FACTORY bun run site:build:live && node apps/site/verification/bundle-check.mjs --mainnet
    sha256sum contracts/deployments/4663.json
    tar -cf - contracts/deployments/4663.json apps/site/dist | ssh <host> 'cd /opt/closari-mainnet/repo && { [ ! -e apps/site/dist ] || sudo mv apps/site/dist apps/site/dist.$(date +%s); } && sudo tar -xf - --no-same-owner && sha256sum contracts/deployments/4663.json'

*Good:* the factory is the one that everybody has on paper, the bundle check passes, and both sums are the same. Then on the server:

    sudo $H/prepare-mainnet.sh

*Good:* "factory 0x..., block ..." with the same factory, and the two addresses of step 3 again.

### 8. Nothing is missing

    sudo $H/switch-to-mainnet.sh --dry-run | grep -c MISSING

*Good:* `0`. Only go on when the launch says that the pool has its money and listing is paused.

### 9. The switch

    sudo $H/switch-to-mainnet.sh

It starts the database, makes a backup if the last one is older than 26 hours, and runs each service's own check: settings, chain, contracts, database, wallets. Then it asks for the chain id: type `4663`. From there it takes about a minute, in which the site and the test network are away.

*Good:* "ok" before all four checks, "/etc/nginx/closari/active -> mainnet", "== Done".

*Otherwise:* before the chain id is typed nothing has changed, and it says what is missing. After it, it says "the switch did not finish": correct the cause and run it again, or go back with `sudo $H/switch-to-devnet.sh`. Neither touches the contracts. While listing is paused, there is no hurry.

### 10. Point C: the look from outside

From another computer, up to five minutes after the switch:

    curl -s https://<domain>/api/v1/status | head -c 40; echo                          # {"data":{"health":"ok","indexer":{"cursor
    curl -s https://<domain>/api/v1/status | grep -o '"chainId":[0-9]*'                 # "chainId":4663
    curl -s -o /dev/null -w '%{http_code}\n' https://<domain>/testnet/rpc               # 404
    curl -sI https://<domain>/ | grep -ic content-security-policy                       # 1

And in a browser: the site has no banner of the test network, a wallet connects on Robinhood Chain, and the pool page shows the opening amount.

**Point C:** `"health":"ok"` goes to the launch, whose guardian now resumes listing. The user starts the uptime check: `https://<domain>/api/v1/status` contains `"health":"ok"`, asked every minute, or as often as the provider's plan allows (`infra/README.md`, "The check from outside").

### 11. Sunday 20:00 ET, the opening listing

20:00 ET is 01:00 UTC on Monday.

    sudo journalctl -u closari-mainnet-keeper -o cat -f | grep -E 'feeds rest|listDay|poolTooSmall|"level":"error"'

*Good:* before the hour one line "the feeds rest, and the next listing waits for them", then for each stock "listDay retry" with `ReferenceStale` about every ten minutes, and no alert. By 20:20 ET three times "listDay sent". Then, from another computer, three markets for each stock:

    curl -s 'https://<domain>/api/v1/markets?state=TRADING' | grep -o '"ticker":"[A-Z]*"' | sort | uniq -c      # 3 NVDA, 3 PLTR, 3 TSLA

*Otherwise:* the last moment is Monday 08:30 ET (13:30 UTC). The keeper tries again every ten minutes at the latest, and what it says about the refusal is under [When a step fails](#when-a-step-fails).

### 12. Monday

| ET | UTC | What to see |
| --- | --- | --- |
| 09:30 | 14:30 | The site takes no more trades |
| 16:05 to 16:20 | 21:05 to 21:20 | In the keeper's log: "settleClose sent" and "settle sent", three times each; "distribute sent" for every market with fees; nine "sweep sent"; then three "listDay sent" for Tuesday |
| 16:30 | 21:30 | No alert `lateSettlement`. If it comes: anybody can settle until 18:00 ET (23:00 UTC), `infra/runbook-launch.md` |
| 21:30 | Tue 02:30 | `cat /var/lib/closari-backup/last-success` shows the night's backup |

**Alerts that are expected**

- `tieZone` (warn), about every second day: a price ended so close to a strike that nobody can say on which side. Those markets are void and pay by their average price. Nothing is to be done.
- `timelockProposed` (critical), whenever the team changes a setting. Compare it with what was announced.
- `poolTooSmall` (critical), every week or two in the evening: the pool has lost enough that a stock finds no room. Top it up the same evening (`infra/runbook-launch.md`, "The pool's level"); the keeper lists within ten minutes.

Everything else has a row in `infra/README.md`, "Alerts".

## The way back

    sudo $H/switch-to-devnet.sh        # asks for: stop mainnet

*Good:* "... runs" for everything that ran before, the price mirror before the keeper, and "== Done". What is not back is named, and running it again starts it.

Before the opening listing this costs nothing. **After it, open positions stay on chain 4663 without a keeper of ours:** start the spare keeper on another computer before, or somebody has to settle by hand each day before 18:00 ET. The data of both networks stays, and `switch-to-mainnet.sh` goes on from there.

After more than an hour without the test network its chain is behind the clock: `infra/README.md`, "Devnet clock".

## When a step fails

| Step | What you see | What to do |
| --- | --- | --- |
| 1 | `nginx -t` fails | Nothing has changed for visitors. Read the line it names, or put the copy back |
| 3 | "KEEPER_PRIVATE_KEY in keeper.env is not a private key" | Somebody wrote into the line. Empty it (`KEEPER_PRIVATE_KEY=`) and run it again: it makes a new key, with a new address for point A |
| 4 | "did not take the test message" | The webhook's address is wrong or was deleted. Make a new one in the channel |
| 6 | The backup fails | `sudo journalctl -u closari-backup@nightly -n 30 -o cat` names the step. "copying": the other host, its ssh key or `known_hosts` |
| 7 | The two sums differ | Do not go on. Send it again |
| 7 | "the site build for the deployed factory" is MISSING | The build was made for another factory: `echo $FACTORY` and build again |
| 8 | "the checkout has no local changes (...)" | It names the files. Look at `sudo git -C /opt/closari-mainnet/repo diff`, then `sudo git -C /opt/closari-mainnet/repo checkout -- <file>` |
| 9 | "its newest block is ... s old" | That RPC stands still. Another provider into the settings |
| 9 | "it holds ... ETH and needs ..." | Point A: the ETH is not there yet |
| 9 | "RPC_ARCHIVE is true, but the node does not serve old state" | The primary RPC is not an archive node |
| 9 | "it is of chain 31337" or "of factory 0x..." | The database was filled from another deployment: `sudo $PWD/infra/shared-host/with-env.sh /etc/closari/indexer.env /opt/closari-mainnet/bin/bun run apps/indexer/src/main.ts --reset`, in the checkout |
| 9 | "somebody still listens on port 18620" | A service that was started by hand: `sudo ss -ltnp 'sport = :18620'` names it |
| 10 | `health` is `noAssets` | The setup of the contracts has not run, or `START_BLOCK` is after it |
| 10 | `health` is `monitorStale` after five minutes | `sudo journalctl -u closari-mainnet-indexer -n 50 -o cat` |
| 10 | `health` is `headOld` or `indexOld` | The primary RPC stands still, or the indexer does not get on: its log |
| 11 | `ReferenceStale` after 20:20 ET | The feeds have not written yet. Wait; after an hour look at the feed in the explorer |
| 11 | `ListingIsPaused` | The guardian has not resumed listing |
| 11 | `poolTooSmall` | The pool holds less than planned: `infra/runbook-launch.md`, step 5 |
| 12 | A unit restarts again and again | `sudo journalctl -u closari-mainnet-<name> -n 50 -o cat`. A setting that was changed takes effect with `sudo systemctl restart closari-mainnet-<name>` |
