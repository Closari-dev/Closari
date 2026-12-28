# Closari on the OVH VPS

Nothing here runs until someone with access does the steps below. M1 serves only the static site; services join in M4–M6.

## One-time VPS setup (Ubuntu 24.04+)

1. Create a non-root `deploy` user with SSH-key login only. It is for the site's files and nothing else: no `sudo`, not in the `docker` group (that group is root under another name). People log in with accounts of their own.
   `adduser --disabled-password deploy && install -d -m 700 -o deploy -g deploy /home/deploy/.ssh`, then write the CI deploy public key to `/home/deploy/.ssh/authorized_keys` in one line that ties it to the web root:

       restrict,command="/usr/bin/rrsync -wo /srv/closari/site" ssh-ed25519 AAAA... closari-site-deploy

   `rrsync` comes with Ubuntu's `rsync` package. Whoever holds this key can write files below that folder and nothing else: no shell, no other command, no forwarding, no reading. Then run `chown deploy:deploy /home/deploy/.ssh/authorized_keys && chmod 600 /home/deploy/.ssh/authorized_keys` (sshd's StrictModes rejects looser ownership or modes). `ssh deploy@<host> id` with the key must answer with an error of `rrsync`, not with an id. In `/etc/ssh/sshd_config` set `PasswordAuthentication no` and `PermitRootLogin no`, then `systemctl reload ssh`.
   **Before reloading sshd or enabling ufw, confirm in a second terminal that a new SSH login with your own account works, and keep the root session open until then.**
2. Firewall: `ufw default deny incoming && ufw allow 22/tcp && ufw allow 80/tcp && ufw allow 443/tcp && ufw allow 443/udp && ufw enable`.
3. Updates and brute-force protection: `apt install unattended-upgrades fail2ban && dpkg-reconfigure -plow unattended-upgrades`.
4. Docker Engine + Compose plugin from Docker's apt repository. On a host set up before this rule: `gpasswd -d deploy docker`, and `chown -R root: /srv/closari/infra`.
5. `mkdir -p /srv/closari/site /srv/closari/infra && chown deploy: /srv/closari/site`. Only the site belongs to `deploy`.
6. Copy `infra/docker-compose.yml`, `infra/Caddyfile` and an `infra/.env` (from `.env.example`, with the real domain) to `/srv/closari/infra/`.
7. Point the domain's A/AAAA records at the VPS, then `cd /srv/closari/infra && sudo docker compose up -d`. Caddy obtains TLS automatically.

## Deploying the site

GitHub → Actions → `deploy-site` → Run workflow. It needs these secrets of the environment `production` (Settings → Environments → `production`), not of the repository: there every workflow on every branch could read them.

| Secret | Value |
|---|---|
| `VPS_HOST` | VPS hostname or IP |
| `VPS_USER` | `deploy` |
| `VPS_SSH_KEY` | private key whose public half is in `deploy`'s `authorized_keys`, made for this only |
| `VPS_KNOWN_HOSTS` | output of `ssh-keyscan -t ed25519 <VPS_HOST>` (pins the host key) |

The workflow builds `apps/site` and rsyncs `dist/` into the web root. It stops when the key is not tied to the web root as in step 1 above. Caddy serves the new files at once; only a change of the `Caddyfile` needs a reload, by hand: `sudo docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile`. Roll back by re-running it on an earlier commit.

On the shared host nothing uses this workflow: the scripts there run under a person's account, and publish the site themselves. Leave the four secrets out, and keep no CI key in any `authorized_keys`. The account that runs `deploy.sh` with `WITH_M5A=1` needs Docker access for the devnet; take it out of the `docker` group before mainnet (`sudo gpasswd -d <account> docker`), whose scripts run with `sudo`.

### GitHub settings (the team, in the web interface)

A workflow file cannot set these:

- Settings → Environments → `production`: **required reviewers**, at least one, with "Prevent self-review" when two people have access; deployment branches: `main` only; the four secrets above.
- Settings → Rules → a ruleset for `main`: a pull request before merging with one approval; the jobs of `ci` as required status checks (all ten: `checks`, `contracts`, `fork`, `keeper`, `launch`, `services`, `host`, `static-analysis`, `site`, `site-e2e`); no force push; no deletion.
- Settings → Actions → General: approval for every run from an outside contributor's fork; the workflow token read-only; "Allow GitHub Actions to create and approve pull requests" off.
- Settings → Code security: secret scanning with push protection, and private vulnerability reporting.
- Every account with write access: two-factor authentication with an app or a key, not by SMS.

## Shared host (existing nginx on 80/443)

On a host where another web server already owns ports 80/443, skip the Caddy stack and use `infra/shared-host/`:

1. Install Bun at the version in `.bun-version` for the deploying user; that user needs sudo, and the host needs nginx and certbot.
2. `sudo install -d -o $USER /opt/closari && git clone --recurse-submodules https://github.com/Closari-dev/Closari.git /opt/closari/repo`
3. Point the domain at the host, then `/opt/closari/repo/infra/shared-host/deploy.sh <domain>`.

The script installs Foundry v1.8.1 under `/opt/closari/toolchain`, builds, publishes `apps/site/dist` to `/var/www/closari`, adds an nginx vhost (certbot adds TLS on first install), and runs `closari-devnet.service`: anvil on `127.0.0.1:18545` (never exposed), with the contracts deployed once by `DeployLocal.s.sol` (the real pool, fee router, token, staking, oracle, factory and `LMSRMarket`; the pool is seeded with 300,000 test USDG; each token gets a mock Chainlink proxy with one round at deploy time; addresses in `/opt/closari/devnet/deploy.log`). To update, `git pull` and run the script again.

anvil persists the chain in `/opt/closari/devnet/state.json`, so a plain re-run keeps the existing deployment: the deployer nonce is already above 0 and the deploy step is skipped. After a contract change, run `REDEPLOY=1 /opt/closari/repo/infra/shared-host/deploy.sh <domain>`. It stops `closari-devnet`, deletes `state.json`, starts the service again, waits for the RPC and deploys the current contracts. Every devnet address and balance is reset.

### Keeper on the devnet

The keeper (`apps/keeper`) runs the daily cycle against the devnet with `MOCK_ROUNDS=true`: it writes mock Chainlink rounds to each token's `MockProxy` (a walk within 2% of the day's reference, with a round 30 s before the bell) and settles each day with `settleClose(token, dayId, roundId)`. `deploy.sh` does not install it. `MOCK_ROUNDS` works on the anvil devnet (chain 31337) only; the keeper refuses it on any other chain. `PRICE_SOURCE` and `HERMES_URL` are retired: the keeper ignores them and logs a warning when an env file still sets them.

1. Copy `infra/shared-host/keeper.env.example` to a file outside the repository (mode 600) and fill in `KEEPER_PRIVATE_KEY` (an anvil test key with no role) and `FACTORY_ADDRESS` (from `devnet/deploy.log`). For several tokens, redeploy the devnet with `CLOSARI_LOCAL_TOKENS=NVDA,TSLA,SPY` in the environment of `deploy.sh`.
2. Fill `__USER__`, `__REPO__`, `__BUN__` and `__ENV__` in `infra/shared-host/closari-keeper.service`, install it in `/etc/systemd/system/`, then `sudo systemctl enable --now closari-keeper`.
3. Logs are JSON lines: `journalctl -u closari-keeper -f`. Alert lines have `"level":"error"` (an info: `"level":"info"`) and an `alert` key; [Alerts](#alerts) says how to forward them and what each one means.

Gas: the keeper's end-to-end run writes its figures to `apps/keeper/gas-report.local.json`, and `security/triage.md` records the measured `settleClose` and `listDay` gas; a day for 12 tokens is about 12 × (`listDay` + `settleClose` + `settleMarkets`) + 7 × 12 × (`distribute` or `sweep`) + claims. A hot spare is the same service with its own key and `ACTION_DELAY_SECONDS=20`, installed under its own unit name (for example `closari-keeper-spare.service`) with its own env file. A spare on the same host shares the primary's failure domain (host, network, RPC): prefer separate infrastructure.

### Indexer and API (M5a)

The indexer (`apps/indexer`) ingests every Closari event into Postgres 16 + TimescaleDB, keeps derived tables, builds settlement proof bundles and runs the monitor; the API (`apps/api`) serves `/v1` (REST), `/trpc` and `WS /v1/stream` on `127.0.0.1:18620`. Neither is installed by a plain `deploy.sh` run.

1. `WITH_M5A=1 /opt/closari/repo/infra/shared-host/deploy.sh <domain>` (the deploy user needs Docker access; the script checks and says so) starts the `closari-postgres` container (published on `127.0.0.1:18632` only, 512 MB with no extra swap, explicit worker limits), reading the superuser password from a bind-mounted file, creates the `closari_indexer` and `closari_api` roles with random passwords, writes `/opt/closari/indexer.env` and `/opt/closari/api.env` (mode 600; `FACTORY_ADDRESS`, `START_BLOCK` and, on the devnet, the relayer's anvil test key), places Permit2's code on the devnet and applies the migrations as `closari_indexer`. On a devnet that already runs contracts deployed before M5a, make the first install `REDEPLOY=1 WITH_M5A=1 /opt/closari/repo/infra/shared-host/deploy.sh <domain>`: it resets the chain and deploys the current contracts, and `indexer.env` and `api.env` get the `FACTORY_ADDRESS` and `START_BLOCK` of that deployment. The addresses can change: copy the new factory from `/opt/closari/devnet/deploy.log` into the env files that the script does not write (keeper, MCP). No secret is ever passed as a command argument: passwords live in `/opt/closari/m5a/*.password` and the env files (all mode 600) and reach Postgres through a file and stdin. An existing but stopped `closari-postgres` is started again. It never touches other containers or vhosts.
2. Dry run before enabling the units, in `/opt/closari/repo`. `with-env.sh` reads an env file as systemd does. Never source one (`. file`): the shell runs it, and prints a line it cannot read, with the password or webhook URL in it.

       E=infra/shared-host/with-env.sh
       $E /opt/closari/indexer.env bun run db:migrate                            # as closari_indexer: "schema version 4"
       $E /opt/closari/indexer.env timeout 120 bun run apps/indexer/src/main.ts  # its opening catch-up; timeout stops it
       NODE_ENV=production $E /opt/closari/api.env timeout 30 bun run apps/api/src/main.ts &
       sleep 5; curl -s http://127.0.0.1:18620/v1/status

   `db:migrate` must report the schema version without an error (a permission error means the database or its
   `public` schema is not owned by `closari_indexer`). The API starts in the foreground and the `timeout` stops it;
   `--check` only looks ([What a service checks by itself](#what-a-service-checks-by-itself)). A start-up failure (configuration, an older schema, an unreachable RPC or database) is one
   JSON line with exit code 1. `/v1/status` must show `indexer.cursor` near the head, `schemaVersion` 4 and no open
   critical alert.

   `RPC_ARCHIVE` (in `indexer.env`, see `infra/shared-host/indexer.env.example` and `apps/indexer/README.md`) says
   whether one of the two RPCs serves historical state, which settlement records need for level 3. Unset, the indexer
   probes it at start; `true` or `false` overrides the probe. On mainnet (Base) a non-archive RPC refuses to start
   unless `RPC_ARCHIVE=false` is set explicitly.
3. Fill `__USER__`, `__REPO__`, `__BUN__` and `__ENV__` in `closari-indexer.service` and `closari-api.service`, install both in `/etc/systemd/system/`, first check that no dry-run process is left (`pgrep -fa 'apps/(indexer|api)/src/main.ts'` prints nothing), then `sudo systemctl enable --now closari-indexer closari-api`. Start the indexer first: it migrates; the API refuses an older schema.
4. Add the two locations of `infra/shared-host/nginx-closari-api.conf` (and the one-line `map` it names, in the `http` context) to the site's HTTPS server block by hand, copying any server-level `add_header` lines into them, `sudo nginx -t && sudo systemctl reload nginx`. Check: `curl -s https://<domain>/api/v1/status` shows the cursor at the head and no open critical alert.
5. To reset the devnet (`REDEPLOY=1`), stop the services first: `sudo systemctl stop closari-indexer closari-api`. `deploy.sh` refuses `REDEPLOY=1` while either unit is active. Then run `REDEPLOY=1 WITH_M5A=1 /opt/closari/repo/infra/shared-host/deploy.sh <domain>`: the env files get the new factory and start block and the indexer resets its chain tables (`bun run indexer -- --reset`). Afterwards `sudo systemctl start closari-indexer closari-api`.
6. A reorg deeper than `REORG_WINDOW` stops ingestion with the critical alert `reorgBeyondWindow`; after checking the chain, `infra/shared-host/with-env.sh /opt/closari/indexer.env bun run indexer -- --resync-from <block>` rewinds there and lifts the stop.
7. Relay kill switch: `infra/shared-host/with-env.sh /opt/closari/api.env bun run --cwd apps/api relay:pause` (and `relay:resume`), or `RELAY_ENABLED=false` in the env file and a restart. The API also pauses itself, with an alert, when the relayer's balance falls below `RELAY_MIN_BALANCE_WEI`. An account whose last 5 relays of a UTC day all reverted gets no more relays that day; reverts in a row over at least 3 accounts raise the alert `relayReverts` and pause nothing.
8. Alerts: JSON log lines with `"level":"error"` (an info: `"level":"info"`) and an `alert` key (`journalctl -u closari-indexer -f`, `journalctl -u closari-api -f`), the `alerts` table, and `GET /api/v1/status` (open alerts and those resolved in the last 7 days). [Alerts](#alerts) says how to forward them and what each one means; `apps/indexer/README.md` says more about the settlement-record and feed alerts, and gives the SQL that re-queues a record stopped by `proofLevelStuck`.

#### Devnet redeploy after the Chainlink settlement change (M8s)

M8s changed the contracts (`DeployLocal` deploys `MockProxy` feeds and no Pyth, so every devnet address changes) and the database (migration `0002` empties the indexer's chain tables; schema version 3). A code change never authorises a deploy: run this only on the user's go-ahead, after the branch is merged. As the deploy user:

1. Update the checkout: `cd /opt/closari/repo && git fetch origin && git checkout main && git pull --ff-only && bun install --frozen-lockfile`.
2. Stop every Closari service: `sudo systemctl stop closari-keeper closari-mcp closari-api closari-indexer`.
3. Redeploy the contracts: `CLOSARI_LOCAL_TOKENS=NVDA,TSLA,SPY REDEPLOY=1 WITH_M5A=1 /opt/closari/repo/infra/shared-host/deploy.sh <domain>`, then read the new factory with `grep -oE 'factory +0x[0-9a-fA-F]{40}' /opt/closari/devnet/deploy.log | tail -1`. Do not start it between 08:20 and 16:00 ET on a trading day (13:00 on an early-close day): a day can be listed only until an hour before its session opens, so the deploy finds none then. The script checks this before it resets the chain, with ten minutes to spare for the deploy, and stops without a reset. It also builds the paper site and publishes it to `/var/www/closari`, over a live build if one is there. The script resets the chain, deploys with on-demand mining, writes the new `FACTORY_ADDRESS` and `START_BLOCK` into `indexer.env` and `api.env`, applies the migrations (`0002` included) as `closari_indexer` and resets the indexer's chain tables.
4. Edit the keeper's env file (outside the repository): delete `PRICE_SOURCE` (and any `HERMES_*` line), add `MOCK_ROUNDS=true`, and set `FACTORY_ADDRESS` to the new factory. If `TOKENS` or `START_BLOCK` is set there, delete the line or give it the new deployment's value: both still name the old chain.
5. In the MCP env file, set `CLOSARI_FACTORY` (and `CLOSARI_START_BLOCK`) to the new deployment if recovery mode is configured there.
6. In `indexer.env`, set `RPC_ARCHIVE=false` for this devnet: anvil keeps the state of about the last 4,000 blocks only, less than six hours at one block every 5 s. `true` is for an RPC that serves the state of every block since `START_BLOCK`.
7. Rebuild the indexer database from `START_BLOCK` before the new API serves: start the indexer alone (`sudo systemctl start closari-indexer`) and wait until its log shows the catch-up near the head (`journalctl -u closari-indexer -f`). A database that still holds a row of the retired UP/DOWN kind (kind 2) from the old deployment breaks `markets.list`, so the API must never serve the old tables; step 3's reset and migration `0002` empty them.
8. Start the rest: `sudo systemctl start closari-api closari-keeper closari-mcp`, then `journalctl -u closari-keeper -n 50 --no-pager` and `curl -s http://127.0.0.1:18620/v1/status | head -c 600`.
9. Check: `schemaVersion` is 3, the cursor is near the head, and no critical alert is open. Five minutes after the next bell, when settlement opens, the keeper log shows `settleClose` for each token, and `/v1/settlements/NVDA/<date>` serves a record at level 1 or above. A live site build must point at the new factory (`VITE_CLOSARI_FACTORY`); publishing it stays a separate step.

Memory: Postgres 512 MB plus 384 MB per unit keeps M5a near 1.3 GB at most. On a shared host the footprint stays this small on purpose: the container has a memory limit, `max_connections=30` (at most 14 of them for the role `closari_api`) and explicit worker limits (`max_worker_processes=8`, `timescaledb.max_background_workers=2`), and only `closari-*` containers and units are touched.

#### Alerts

Every alert has a code with one severity. Each service posts its alerts to a webhook, at most once per key per hour:

- `ALERT_WEBHOOK_URL_CRITICAL` gets the critical ones: someone should look at once.
- `ALERT_WEBHOOK_URL_WARN` gets the warn ones: the same day is soon enough.
- `ALERT_WEBHOOK_URL` stands in for either of the two that is not set. An `info` alert is never posted.

The body is one JSON object with `alert` (the key: the code, often followed by the token, day or market it is about), `code`, `severity`, `msg` and the alert's own fields. It also has `text` and `content`, the same alert in words with what to do: an incoming webhook of a Slack or Discord channel shows them as a message. One URL may stand in for both severities, but then turn the channel's notifications on for every message. A webhook URL is a secret: it belongs in the env files only, and the services never log it. A post that fails, or that the webhook answers with an error status, is tried again after 2, 10 and 30 seconds; each failure is an `alert webhook failed` line in the log. When all four tries failed, the alert is posted again once its check raises it a minute later or more.

<!-- alert-table: generated from ALERT_CODES by `bun run scripts/docs/alert-table.ts --write` -->

| Code | Severity | Raised by | Meaning | What to do |
| --- | --- | --- | --- | --- |
| `i1` | critical | monitor | A trading market's cash is below its liability (I1). | Have the guardian pause listing, then read the market's cash() and liability() on chain to confirm it. |
| `i2` | critical | monitor | A market's USDC balance does not cover its cash and fees (I2). | Have the guardian pause listing, then compare the market's USDC balance with cash() and feeEscrow() on chain. |
| `lateTrade` | critical | keeper, indexer | A trade was mined at or after its market's halt time (I7). | Have the guardian pause listing, then compare the time of the trade's block with the market's haltTs. |
| `poolSolvency` | critical | monitor | The pool holds less USDC than its free cash plus the payouts it owes, or fewer LP shares than are queued. | Have the guardian pause listing, then compare the pool's balances with freeCash, owedTotal and queuedShares on chain. |
| `recomputeMismatch` | critical | monitor | A final close or a market outcome differs from the reference recompute of its settlement record. | Have the guardian pause listing (a safety stop), then compare the day's record in /v1/settlements with the chain. |
| `dayVoidStop` | critical | monitor | Day voids were above 10% on each of the last 3 trading days (a safety stop). A tie does not count: it voids one market, not the stock's day. | Have the guardian pause listing until the reasons of the void days are understood and fixed. |
| `voidLossStop` | critical | monitor | The pool lost more than 25% of the budgets of voided markets over the last 5 trading days (a safety stop). | Have the guardian pause listing, then look for accounts that trade shortly before foreseeable voids. |
| `noDayFinal` | critical | keeper | A day has no result 7 minutes after the bell, 2 minutes after settlement opened. That holds up every stock: while a traded market of the day is open, the factory takes no new day from anybody. If nobody can settle it, the keeper goes on by itself two hours after the bell (18:00 ET, 15:00 on an early close): it voids the day (NO_PRICE), sweeps it and lists all stocks. | If the keeper itself is at fault, call settleClose from any funded account within 2 hours of the bell; if the price feed is silent, tell the traders that the day will be void, and check after 18:05 ET that all stocks are listed. |
| `lateSettlement` | critical | monitor | The indexer sees no final close for a listed day 10 minutes after the bell. | Check that the keeper runs and has gas, and if it cannot settle, call settleClose from any funded account within 2 hours of the bell. |
| `guardianVoid` | critical | monitor | The guardian multisig voided a market in the last 24 hours; the alert names the market and the hash of the reason. | Compare the market and the hash with the void the team published, and if the team did not make it, treat the guardian's keys as stolen and replace them before the next listing. |
| `depositsClosed` | critical | monitor | Deposits into the pool were closed in the last 24 hours. The guardian can do that at once, without a proposal. Withdrawals are not touched. | Check that the team did it, and look for a proposal in the timelock that sets the deposit cap, because it would open deposits again when it is executed; if the team did not do it, treat the guardian's keys as stolen. |
| `feedUnreadable` | critical | monitor | A listed asset's Chainlink proxy reverts on latestRoundData, so its days cannot settle. | Call latestRoundData on the proxy through another RPC, and while it reverts have the guardian skip the token's coming days. |
| `feedAccessController` | critical | monitor | A listed asset's Chainlink proxy has an access controller, so the oracle may no longer read it. | Check that the oracle can still read the proxy, and if it cannot, have the guardian skip the token's coming days. |
| `feedPhaseChange` | critical | monitor | A listed asset's Chainlink proxy moved to a new aggregator within the last day. | Check the new aggregator's earliest rounds and run the feed check (`bun run --cwd packages/core feed-check`) before the next bell. |
| `oraclePausedTrading` | critical | monitor | The price oracle of a stock token is paused before the end of trading, and the stock has markets. Nobody can trade in them while it is. If the pause lasts until the settlement, the day is void at the average prices of the hour before the open, and prices that somebody pushed just before the pause are paid. The alert names the markets. | Have the guardian void this stock's markets within three hours of the pause, and before 9:30 ET at the latest (`bun run launch:batch --void <market>,<market> --reason "<text>"`), unless a dividend or split step has been applied: then no void. |
| `multiplierChanged` | critical | monitor, keeper | The multiplier of a stock token has changed since an unsettled day of the stock was listed. The issuer can do that at any time, in the middle of a session and without announcing it on the chain. Our contracts compare the multiplier with the one at the listing: trading in the day's markets stops, and the settlement treats the change as a corporate action. The alert ends when the day is settled. | Look up on the stock token's page why the multiplier changed, tell the traders what happens to the day, and enter a payment or a split that was not on the list of days that are left out (packages/core/src/calendar/left-out.ts). |
| `stockTouched` | critical | monitor | The price of a listed stock was paused, or its multiplier was changed, after a day was listed and before it was settled; one alert for each such transaction, also for one that undoes another. The contracts read both only in the call that settles, so they do not see a change that was undone before, while the round with the closing price can carry it. The alert ends a day after the close, when the day is settled. | Look up why it happened, and before 9:30 ET have the guardian void the day's markets (`bun run launch:batch --void <market>,<market> --reason "<text>"`) if the change was undone or will be before the settlement, for one that still stands then voids the day by itself; after 9:30 ET nobody can void, so compare the round with the closing price with other markets and tell the traders. |
| `chainVeryLate` | critical | monitor | The newest block of the chain is a minute or more behind real time, or it is late over the end of trading (9:30 ET) or the close. While the chain is late at 9:30 ET people can still trade after the opening price is known. The API gives no quotes and no relays meanwhile, but anybody can trade on the chain. | If it covers 9:30 ET, have the guardian void the open markets that the alert names (`bun run launch:batch --void <market>,<market> --reason "<text>"`), which works as long as the chain's time is before their halt. |
| `stockTwice` | critical | monitor | The same stock token has markets under two addresses for one day, so a second view of it is on the allow-list. The pool then carries the stock's risk twice. | Have the guardian pause listing, find out which address is the hub's view (`viewOf`), and take the other one off the allow-list through the timelock. |
| `stockMismatch` | critical | monitor, keeper | An address on the allow-list does not stand for a stock that Closari knows, or for another one than its entry says, or it is not the view that Closari's own hub made: a look-alike can have the same code. The keeper does not list it. | Compare the address with contracts/config/assets.8453.json and with core's LAUNCH_STOCKS, and have the guardian skip its days until it is clear what it is. |
| `calendar` | critical | keeper | The on-chain session of today or tomorrow differs from the NYSE table. | Compare both with the NYSE calendar, then correct the on-chain calendar through the timelock or have the guardian skip the day. |
| `txPending` | critical | keeper | A keeper transaction has had no receipt for 60 seconds, and the keeper sends nothing else until its nonce is used. | Look up the hash in the alert on both RPCs; the keeper replaces the transaction by itself, so step in only if the alert comes back after an hour. |
| `txFeeCap` | critical | keeper | MAX_FEE_GWEI is too low to send, or to replace a stuck transaction, so the keeper settles nothing. | Raise MAX_FEE_GWEI in the keeper's env file and restart the keeper. |
| `noTokens` | critical | keeper | The keeper knows no token, neither from TOKENS nor from the allow-list's events. | Set START_BLOCK to the block of the allow-list's earliest AssetSet or before it, or name the tokens in TOKENS, and restart the keeper. |
| `dayNotListed` | critical | keeper | A token's day was not listed in time and can no longer be listed: listing ends an hour before the open. The alert names the last refusal. | Clear the cause of the refusal before the next session's listing; for NoMarketsOpened the pool is too small, so add USDC from the pool's depositor address, or lower the budgets. |
| `stepListEnded` | critical | monitor | The day until which the ex-days of a listed stock were checked has passed, or was never entered. The keeper goes on listing the stock, and a dividend or split step would come without an alert. It comes once a day until the date is renewed. | Look on the company's investor page for dividends and splits, enter each ex-day and the new `checkedUntil` date with its source in packages/core/src/calendar/steps.ts, and deploy the keeper and the indexer. |
| `poolTooSmall` | critical | keeper | The factory refuses to list a stock's next day because the pool has no room for its markets. Nothing that waits makes room, so that day opens without them. | Top up the pool with the amount and the command that `bun run launch:pool` names (infra/runbook-launch.md) until one hour before the open; the keeper then lists within ten minutes. |
| `nextDayUnlisted` | critical | monitor | The next session opens in less than 12 hours, or is open, and a listed token has no day in it: the keeper is gone, or it could not list. | Check that the keeper runs and read its listDay lines; until an hour before the open anybody can call listDay(token, dayId) from a funded account. |
| `marketNotSwept` | critical | keeper | A traded market of an earlier day is not swept, and until it is the pool takes no new day (SweepsPending). | Read the keeper's lines for the market in the alert, then simulate settleMarkets, distribute and sweep for it by hand to see what refuses. |
| `balance` | critical | keeper | The keeper's ETH is down to what it keeps for settling (MIN_BALANCE_WEI), or a claim would take it below that: it only settles, sweeps and lists, works off the withdrawal queue down to half of that, and pays nobody. With `empty` in the key it cannot pay for a transaction at all. With `queue` in the key, the waiting withdrawals will cost more than it has for them, and no day can be listed until they are paid. | Send ETH for gas to the keeper's address. |
| `headStale` | critical | keeper | The newest block that the keeper's RPCs know is more than 2 minutes old: the nodes stand still, or the chain does. | Compare the head with a block explorer, and point RPC_URL at another provider if only the keeper's nodes stand still. |
| `keeperStalled` | critical | keeper | For 5 minutes no tick of the keeper has succeeded on a current block, so nothing is settled, swept or listed. | Read the keeper's latest error lines, check both RPCs, and restart the keeper; a day that nobody settles within 2 hours of the bell is void. |
| `noAssets` | critical | indexer | The catch-up found no AssetSet event since START_BLOCK, so the indexer knows no tokens. | Set START_BLOCK to the deployment block and rebuild the tables with `bun run indexer -- --reset`. |
| `startBlockAfterAssets` | critical | indexer | A listed token never appeared in an AssetSet event since START_BLOCK. | Set START_BLOCK to the deployment block and rebuild the tables with `bun run indexer -- --reset`. |
| `logsUnpageable` | critical | indexer | eth_getLogs keeps failing for a single block, and ingestion cannot get past it. | Check the RPC provider's status and limits, and point RPC_URL at another provider if it still refuses the block. |
| `logDecodeFailed` | critical | indexer | This build cannot decode a log of a Closari contract, and ingestion cannot get past it. | Check that the deployed contracts and the running build match, then deploy the indexer build that knows the log. |
| `reorgBeyondWindow` | critical | indexer | A reorg is deeper than REORG_WINDOW, and ingestion has stopped. | Check the chain on another node, then run `bun run indexer -- --resync-from <block>`, which rewinds there and lifts the stop. |
| `timelockProposed` | critical | monitor | A proposal of the timelock waits, and anyone can execute it from the time in the alert on. | Compare its calls with a change the owner multisig announced, and have the owner or the guardian multisig cancel it before that time if they differ. |
| `timelockWatchReset` | critical | monitor | The stored position of the timelock watch was above the chain's head or no number, so the watch may have been blind. It starts again from START_BLOCK. | Read the timelock's Proposed and Executed events since the last known proposal by hand, and find out who wrote the position, which only the indexer's database user can. |
| `timelockNoDelay` | critical | monitor | The timelock has no delay although the setup is over, so any change takes effect at once. | Have the guardian pause listing, and have the owner multisig set the delay through the timelock now. |
| `monitorStale` | critical | api | The monitor has not completed a run for 5 minutes, so a missing monitor alert means nothing. | Check that the indexer process runs, read its log for failed monitor jobs, and restart it. |
| `depositCapSet` | warn | monitor | The most that the pool may be worth with a new deposit was changed in the last 24 hours. | Compare the cap in the alert with the proposal that the team signed, and close deposits with the guardian if it is another one. |
| `dayVoid` | warn | keeper | A token's day ended void, and with it all its markets; the alert names the reason. | Check the reason against the feed, the token and the calendar of that day. |
| `dayVoids7d` | warn | monitor | More than 10% of the token-days of the last 7 trading days ended void. A tie does not count: it voids one market, not the stock's day. | Review the reasons of the void days before 3 such days in a row raise the safety stop dayVoidStop. |
| `tieZone` | warn | keeper | Two or more of a stock's markets of one day, and more than a quarter of them, voided in their tie band. | Review the token's strike distances if this happens on several days. |
| `proofUnverifiable` | warn | monitor | The settlement record of a day failed a check or could not be completed. | Read the failed check in the day's /v1/settlements record and compare it with the chain; the indexer rebuilds a settled day's record by itself. |
| `proofLevelShortfall` | warn | monitor | A day's settlement record passed every check it ran but stopped below the expected level, because a read failed. | Check the indexer's RPC and wait for the rebuilds; proofLevelStuck follows if they do not help. |
| `proofLevelStuck` | warn | indexer | A day's settlement record is still short after 8 rebuilds, and the indexer has stopped rebuilding it. | Restart the indexer on an RPC that serves historical state, or run the SQL that the alert carries to queue the day again. |
| `proofLevelSameBlockToken` | warn | monitor | A day's settlement record is final at level 2, because the settlement block itself changed the token's corporate-action or pause state: a void at the bell is not confirmed at level 3. | Read the token's multiplier and pause state just before the settlement block and check that the day's outcome fits them. |
| `proofBuildFailing` | warn | indexer | A day's settlement record failed to build three times in a row. | Read the error in the alert, which is usually an RPC that cannot serve the feed's rounds, and fix or replace that RPC. |
| `feedStale` | warn | monitor | During the session, a listed asset's feed has not written a round for 20 hours. | Compare the feed's page at Chainlink with the market price, and have the guardian skip the token's next day if the feed has stopped. |
| `feedStepAboveBand` | warn | monitor | A feed's median step over the last 5 trading days is above 125% of the asset's tie band. | Check the feed's deviation threshold at Chainlink, and widen the asset's tie band through the timelock if the threshold has changed. |
| `oraclePaused` | warn | monitor | The price oracle of a stock token is paused while a day of the stock is not settled, and no guardian void is called for: trading has ended, or a dividend or split step voids the day anyway. | Watch whether the pause ends before the settlement, five minutes after the bell; if it does not, the day is void and every market pays its void prices. |
| `multiplierPending` | warn | monitor | A dividend or split step of a listed stock is ahead: the token has a change pending, or the day is on the list of known ex-days (packages/core/src/calendar/steps.ts). A day that is listed before the step will be void, and whoever foresees that can trade just before the step at the cost of the others. The alert says so again when the step has been applied and the day is still left out. | Have the guardian skip the stock's day (`bun run launch:batch --skip <ticker> <day>`) before the bell of the trading day before, and open it again with `--unskip` after the step has been applied. |
| `daySkipNeeded` | warn | monitor | A day of a listed stock is on the list of days that are left out (packages/core/src/calendar/left-out.ts): the company pays its dividend on it, or it is the eve or the day of a split. The keeper does not list it, but the factory still takes it from anybody, from the bell of the trading day before on. The alert comes every day, and every hour in the last day, until the factory shows the skip. | Have the guardian skip the stock's day (`bun run launch:batch --skip <ticker> <day>`) before the time in the alert, or, if the day is listed already, tell the traders that it is expected to be void. |
| `leftOutOpen` | warn | monitor | The list of days that are left out has no date for something that will come, such as a company's next dividend payment. It is a reminder once a week for each stock, not a fault: companies name the day with their results. If it is missed, that day is listed, and it is void when the stock token takes the dividend in. | Look at the company's newest results (the alert says where) whether it has named the day, enter it with its source in packages/core/src/calendar/left-out.ts, and deploy the keeper and the indexer. |
| `leftOutIncomplete` | warn | monitor | A stock token's multiplier changed, or its price was paused, on a day that is not on the list of days that are left out. So the list lacks something, and a day like this one could be listed again. | Find out why it happened (the issuer's page and the company's news), enter such days in packages/core/src/calendar/left-out.ts, and deploy the keeper and the indexer with it. |
| `chainLate` | warn | monitor | The newest block of the chain is more than 10 seconds behind real time. Base leaves no block out, so after a halt it can run on time that is over, and trading hours and the close go by the chain's time. | Look at the chain's status page and at a block explorer, and be ready for chainVeryLate. |
| `serverClock` | warn | monitor | This server's clock differs from real time, as the web servers of the RPCs name it, by more than 5 seconds. The chain itself may be on time. | Check the time service of the host (`timedatectl`). |
| `logSyncFailed` | warn | keeper | The keeper cannot read event logs: it goes on settling the tokens it knows, while trader claims and deferred payouts wait. | Check the log limits and the status of the keeper's RPCs; the keeper reads on from where it stopped. |
| `rpcDown` | warn | keeper | One of the keeper's two RPCs has not answered for three ticks in a row, or it serves another chain and is not used. | Check that RPC's status and key, because the keeper has nothing to fall back on until it answers again. |
| `action` | warn | keeper | A keeper action failed for a reason that waiting does not cure (the key ends in the error's name), or it failed five times in a row (the key ends in `stuck`). | Top up the keeper's ETH for InsufficientFunds, check the RPC for a stuck action, and for any other error simulate the call by hand. |
| `reverted` | warn | keeper | A keeper transaction was mined and reverted. | Look up the hash in the alert for the reason; the keeper tries the action again by itself. |
| `stepListEnds` | warn | monitor | The list of known ex-days was checked for a listed stock only until a day that is at most 14 days away. The alert comes once a day until the date is renewed. | Look on the company's investor page for dividends and splits, enter each ex-day and the new `checkedUntil` date with its source in packages/core/src/calendar/steps.ts, and deploy the keeper and the indexer. |
| `dayHeldBack` | warn | keeper | The keeper does not list a stock's next day yet, because a dividend or split step of the stock is still to come, or because the multiplier has just changed by more than half a percent and the price feed has written no round since (the detail then has `changedAt`). It lists the day by itself after that. Anybody else can list it before. | If the day is not skipped yet, have the guardian skip it now (`bun run launch:batch --skip <ticker> <day>`), which works as long as nobody has listed it, and open it again with `--unskip` after the step has been applied. |
| `listingPaused` | warn | monitor | The guardian has paused listing, so the keeper lists no new day, and nextDayUnlisted says nothing meanwhile. Markets that are listed already go on. | If the reason for the pause is gone, have the guardian resume listing at least an hour before the open, or that day has no markets. |
| `daySkipped` | warn | monitor | The guardian has skipped the next session of a listed stock, and the day is not on the list of days that are left out. The stock has no market on that day. | If the skip was not meant, have the guardian take it back at least an hour before the open. |
| `listForced` | warn | keeper | The keeper listed a day at the wait deadline while steps of an earlier day were pending. | Find the pending steps named in the alert in the keeper's log and clear what holds them up. |
| `reserved` | warn | keeper | The keeper sees the markets reserve so much of the pool that after one worst day it could no longer list all of the next day's: more than RESERVED_ALERT_BPS of its worth, or without that setting the share that follows from the pool's own limit (a sixth at 20%, so a pool below 72 USDC with six markets of 2). | Check that finished markets are swept, and if they are, top up the pool with the amount that `bun run launch:pool` names. |
| `poolReserve` | warn | monitor | The monitor sees the markets reserve so much of the pool that after one worst day it could no longer list all of the next day's: more than RESERVED_ALERT_BPS of its worth, or without that setting the share that follows from the pool's own limit (a sixth at 20%, so a pool below 72 USDC with six markets of 2). | Check that finished markets are swept, and if they are, top up the pool with the amount that `bun run launch:pool` names. |
| `rpcHead` | warn | keeper | The heads of the keeper's two RPCs have been 10 seconds or more apart for three ticks; from 30 seconds on the keeper leaves the older one alone. | Compare both with a block explorer and replace the RPC that lags or follows another branch. |
| `headGap` | warn | monitor | The heads of the indexer's two RPCs are more than 15 seconds apart. | Compare both with a block explorer and replace the RPC that lags or follows another branch. |
| `secondaryRpcDown` | warn | monitor | The indexer's second RPC did not answer, so the head gap cannot be measured. | Check the second RPC's address in the env file and its provider's status page. |
| `reorgNearWindow` | warn | indexer | The indexer repaired a reorg at or below the lower edge of REORG_WINDOW. | Check how deep reorgs get on the chain and raise REORG_WINDOW if this can repeat. |
| `readUnavailable` | warn | indexer | The RPC had no data for a read that belongs to an event, so the row is stored with a flag and without those fields. | Point RPC_URL at a node that serves historical state, then run `bun run indexer -- --resync-from <block>` with the block in the alert. |
| `positionMismatch` | warn | indexer | An account's indexed shares differed from shares() on chain and were computed again. | Compare the position in the API with shares() on chain, and rebuild the tables with `bun run indexer -- --reset` if they still differ. |
| `indexerLag` | warn | monitor | The indexer has been more than LAG_ALERT_BLOCKS behind the head for 2 minutes. | Read the indexer's log for failed ticks or refused pages and check its RPC's limits. |
| `timelockUnexecuted` | warn | monitor | The waiting time of a timelock proposal is over, and it is neither executed nor cancelled. | Execute it if it is still wanted, or have the owner or the guardian multisig cancel it, because anyone can execute it at any time. |
| `timelockDelayShort` | warn | monitor | The timelock's delay is under 48 hours after the last day set for that in TIMELOCK_FINAL_DELAY_BY, or that day is not set. | Have the owner multisig set the final delay through the timelock, or put the day from the launch manifest into the indexer's environment. |
| `priceMirrorSilent` | warn | testnet | The real prices of the tokens in the alert have not reached the test network for 5 minutes, so its prices stand still. | Read the mirror's log, and check that SOURCE_RPC_URL answers and that the test network makes blocks. |
| `priceMirrorLow` | warn | testnet | The price mirror's key has little test ETH left to write prices with. | Send test ETH to the address in the alert. |
| `monitorCheckFailed` | warn | monitor | A monitor check failed three times in a row, so what it watches is not being watched. | Read the error in the alert, which usually points at the RPC or the database. |
| `jobFailed` | warn | indexer | A periodic job of the indexer or its monitor failed three times in a row. | Read the error in the alert, which usually points at the RPC or the database. |
| `tickFailed` | warn | keeper, indexer | Three ticks in a row failed: the keeper or the indexer is getting no work done. | Read the error in the alert, fix the RPC or the database it points at, and check that ticks pass again. |
| `relayAutoPaused` | warn | api | The API paused relaying by itself, because the relayer's balance is low. | Fix the reason named in the alert, then run `bun run --cwd apps/api relay:resume`, which also resolves it. |
| `relayReverts` | warn | api | The last 5 relays all reverted, and they were of at least 3 accounts, so the cause is hardly one user. Relaying goes on within its daily gas budget. | Look up the reverted transactions; if the cause is ours, run `bun run --cwd apps/api relay:pause` until it is fixed. |
| `relayFeeCap` | warn | api | MAX_FEE_GWEI is below the base fee, so relays are refused. | Wait for fees to fall, or raise MAX_FEE_GWEI in the API's env file and restart it. |
| `usdgProbeFailed` | warn | api | The API could not tell whether USDC supports EIP-3009 and keeps the previous mode. | Check the API's RPC if the alert stays open. |
| `usdgModeChanged` | warn | api | The way to sign USDC payments changed between EIP-3009 and Permit2. | Check the USDC contract for an upgrade that explains the change and confirm the new mode fits it. |
| `streamListen` | warn | api | The stream's LISTEN connection to Postgres went silent, and the API is opening it again. | Check Postgres and its connection limit if the alert stays open or comes back. |
| `streamCapacity` | warn | api | More than 80% of the allowed stream connections are in use. | Look for one client that holds many connections in the proxy's log, and plan a second API instance if the load is real. |
| `proxyNoRealIp` | warn | api | A trusted proxy sent no X-Real-IP, so its clients share one rate-limit bucket. | Set X-Real-IP in the proxy as infra/shared-host/nginx-closari-api.conf does, then restart the API. |
| `poolUnbooked` | info | monitor | The pool holds more USDC than its books count, because somebody sent it by a plain transfer. No value moves until it is booked. | If the team sent it, call bookTransfer() from the pool's depositor address; anything else can stay where it is. |
| `proofLevelSameBlock` | info | monitor | A day's settlement record is final at level 2 with a note, because the settlement block itself changed the feed's latest round. | Nothing is needed: the record is final and is not rebuilt. |
| `multiplierStep` | info | monitor | The multiplier of a stock token has changed, and no unsettled day was listed before the change. | Do nothing: later days are listed with the new multiplier. |

<!-- alert-table: end -->

#### Proxy headers and trust

- The API reads the client address (`X-Real-IP`) and the country, region and ASN headers only from peers in `TRUSTED_PROXY_CIDRS`; `X-Forwarded-For` is never used. **The proxy must overwrite all four on every request** so a client's copy cannot pass through: `infra/shared-host/nginx-closari-api.conf` sets `X-Real-IP` to `$remote_addr` and the three geo headers to empty, and the Caddyfile does the same with `header_up X-Real-IP {remote_host}` and `header_up -X-Closari-…`. Never replace one of those lines with a pass-through.
- The default `TRUSTED_PROXY_CIDRS` is loopback (`127.0.0.1/32,::1/128`). On a shared host that makes **every local process a trusted proxy**: any of them can send its own `X-Real-IP` or country header. That is the devnet's setting.
- **Mainnet on the shared host** trusts two addresses and not all of loopback. nginx connects from `127.0.18.10` (`proxy_bind` in `production/nginx-locations.conf`), our MCP server calls the API from `127.0.18.11` (`MCP_API_SOURCE_ADDRESS`), the API has `TRUSTED_PROXY_CIDRS=127.0.18.10/32,127.0.18.11/32` and the MCP server `MCP_TRUSTED_PROXY_CIDRS=127.0.18.10/32`. A connection from any other address, `127.0.0.1` included, counts as itself, whatever its headers say. Both addresses are loopback, so they need no setup on the host. What remains: Linux lets every local process pick its loopback source address, so a hostile one that knows these two could still claim to be the proxy. It would gain a false client address for the rate limits and a false country header, and nothing else: no key, no signature and no right depends on either.
- In Compose the trusted peer is Caddy's fixed address (`172.30.18.10/32`) and the API listens on the private network only.
- IPv6: the site's HTTPS server block must listen on `[::]:443` as well, and the domain's AAAA record must point at the host. IPv6 clients are rate-limited per `/64`.
- Do not log `Sec-WebSocket-Protocol` (nor `Authorization`) in any proxy access log: a browser client sends its API key in it. nginx's `combined` format does not log them, and the Caddyfile deletes them from its JSON access log. `/api/v1/stream` is proxied with the WebSocket upgrade headers and a one-hour read timeout.
- **The country.** On the test network the country header is empty, and in `GEOFENCE_MODE=header` a missing country passes. On mainnet nginx looks the address up ([The country map](#the-country-map)), and `GEOFENCE_MODE=strict` refuses buys and relays from the countries in `packages/core/src/geo/list.ts` and from an address whose country is unknown. That list is in one place, for the API and the site alike; it is a legal question and not one of this file. The geofence is a mitigation, not a defence: a VPN, a proxy or a wrong entry in the data gets around it, regions and network numbers are not known here, and the contracts can be called directly.

#### Database ownership and roles (production)

- **Who migrates.** The indexer applies the migrations at start (`bun run db:migrate` does the same by hand), under a lock on `closari_migrations` that the API's role cannot take, always as `closari_indexer`. That role owns the database and the `public` schema, so it owns every table and Timescale object it creates, and the migration's `ALTER DEFAULT PRIVILEGES` (which only covers objects created by the migrating role) gives `closari_api` `SELECT` on every later table. Never run migrations as a superuser: the tables would then belong to it and later migrations by the indexer would fail.
- **Roles and privileges.** Ops create the two roles (`deploy.sh` on the shared host, `postgres-init/10-roles.sh` in Compose); the migration only grants to roles that exist and warns when one is missing. `closari_indexer` writes the chain tables and holds `CREATE` on `public`. `closari_api` reads everything, writes only `api_keys`, `api_key_links`, `trade_intents`, `relays`, `api_alerts` and `api_state`, and has **no `CREATE` privilege**: it can neither create nor alter tables. Check with `\dp` and `\dn+ public` after the first start.
- **The extension** is created by a superuser once (`CREATE EXTENSION timescaledb`), by `deploy.sh` or the init script, before the first migration.
- **A database created before the last `0000_init` change must be reset.** `0000_init.sql` was edited in place while M5a was in review, and migrations are recorded by name, so an older database is not updated. Drop and recreate it (`DROP DATABASE closari`, recreate it, roles and extension as above) and let the indexer re-ingest from `START_BLOCK`. Nothing is deployed to a production chain yet, so no data is lost this way; once one is, schema changes become new numbered migrations only.

#### Devnet clock

On the devnet, anvil mines a block every 5 s and the chain clock is synced to wall time, so the `price_1m` aggregate refreshes normally. After a devnet restart or a long stop the chain's time can fall behind the wall clock, and the aggregate then waits for blocks "from the past". Resync it, then mine one block:

    cast rpc evm_setNextBlockTimestamp "$(date +%s)" --rpc-url http://127.0.0.1:18545 && cast rpc evm_mine --rpc-url http://127.0.0.1:18545

#### Settlement evidence

The offline verifier needs no trust anchors. A settlement bundle is Chainlink round evidence (the close round, the round after it or the phase evidence, the latest round at settlement, the guard values and the markets), all public chain data. Level 1 checks the rule on the bundle alone, level 2 re-reads the rounds through any RPC, and level 3 reads the feed and the token at the settlement block, which needs the indexer's primary RPC to serve historical state.

#### Docker Compose stack (dedicated VPS)

`docker-compose.yml` also runs `postgres`, `indexer` and `api` next to Caddy, with `/api/*` routed to the API. Put the three passwords in `infra/.env` (random hex: they also stand in a URL, where other characters would have to be percent-encoded), set `RPC_URL` in `indexer.env` and `api.env` to an address the containers can reach (`127.0.0.1` inside a container is the container itself, not the host), run `chmod 600 infra/.env infra/indexer.env infra/api.env`, create `indexer.env` and `api.env` beside it from the shared-host templates (leave out `DATABASE_URL`, `API_HOST`, `API_PORT` and `TRUSTED_PROXY_CIDRS`, which Compose sets), and clone the repository to `/srv/closari/repo` with `bun install --frozen-lockfile` run on the host. `postgres-init/10-roles.sh` runs only on an empty data volume. IPv6: with Docker's default setup, IPv6 clients reach Caddy through the userland proxy and all appear as one address, so they share one rate bucket (and `X-Real-IP` is that address). Enable IPv6 in the Docker daemon (`ipv6` and `ip6tables`) to give them their own addresses, or accept the shared bucket.

### MCP server (M6)

The MCP server (`apps/mcp`) lets agents read markets, quote, and build and relay trades and claims. It holds no keys and keeps no state: every tool calls the public API, so the API (`CLOSARI_API_URL`, default `http://127.0.0.1:18620`) must be running before it starts. `deploy.sh` does not install it.

Operations: `infra/runbook-mcp.md` (crash or hang, dropped transports, API or RPC trouble, API keys, rollback). Agent flows: `apps/mcp/README.md`, "Recovery". Users who need their funds while Closari's services are down: `docs/keep-access-to-your-funds.md`.

1. Copy `infra/shared-host/mcp.env.example` to a file outside the repository (mode 600). Set `MCP_ALLOWED_HOSTS` to include the public host name that nginx serves (`<public-mcp-host>`).
2. Fill `__USER__`, `__REPO__`, `__BUN__` and `__ENV__` in `infra/shared-host/closari-mcp.service` with the same values as the keeper unit, install it in `/etc/systemd/system/`, then `sudo systemctl enable --now closari-mcp`.
3. Check it: `curl -s http://127.0.0.1:18640/healthz`. Logs are JSON lines: `journalctl -u closari-mcp -f`.
4. Add the block from `infra/shared-host/nginx-closari-mcp.conf` by hand inside the site's `server` block, then `sudo nginx -t && sudo systemctl reload nginx`. It sets `X-Real-IP` (the only client-address header the MCP server reads), clears the upstream `Connection` header, overwrites the geo headers with the proxy's own values, turns buffering off for the event stream and caps request bodies at 256 KiB.

Trusted proxies, on both hops. The geofence and the rate limits see the real caller only if each hop trusts the one before it:

- nginx to MCP: the MCP server reads the client address and the country, region and ASN headers only from a peer in `MCP_TRUSTED_PROXY_CIDRS` (default loopback). From any other peer it uses the peer's own address and ignores those headers.
- MCP to API: the MCP server forwards them as `X-Real-IP` and the geo headers, and the API accepts them only from a peer in its own `TRUSTED_PROXY_CIDRS`. On this host both servers use loopback, which the API trusts by default. If the MCP server runs elsewhere, add its address to the API's `TRUSTED_PROXY_CIDRS`, or every hosted caller counts as the MCP host.

Optional recovery settings. With `CLOSARI_RPC_URL` and `CLOSARI_FACTORY` in the env file (and `CLOSARI_START_BLOCK` set to the factory's deployment block), the default mode `auto` moves a tool to the chain when the API is down, so exits keep working. Without them the server needs the API. See `infra/runbook-mcp.md`, section 3.

For an agent that runs the server locally (stdio), no service or proxy is involved. The client config launches the process and, optionally, passes an API key (placeholders only):

```json
{ "mcpServers": { "closari": { "command": "bun", "args": ["run", "<repo>/apps/mcp/src/stdio.ts"],
  "env": { "CLOSARI_API_URL": "https://<api-host>", "CLOSARI_API_KEY": "cls_<key>" } } } }
```

The Compose `mcp` service and the install on the devnet follow the M5a API install, and happen on the user's go-ahead. A code change alone never authorizes a deploy.

### Public test network

The gateway (`apps/testnet`) lets visitors read the devnet, send their own signed transactions and get test money. It is the only way in: anvil stays on `127.0.0.1:18545` and must never be proxied, because it obeys anybody who can reach it. `deploy.sh` does not install the gateway. What it takes and refuses: `apps/testnet/README.md`. Everything on this network is test money with no real value.

1. Limit what anvil may use of the shared host: `sudo install -D -m 644 infra/shared-host/closari-devnet-limits.conf /etc/systemd/system/closari-devnet.service.d/limits.conf && sudo systemctl daemon-reload && sudo systemctl restart closari-devnet`. Check with `systemctl show closari-devnet -p MemoryMax -p CPUQuotaPerSecUSec`.
2. Copy `infra/shared-host/testnet.env.example` to `/opt/closari/testnet.env` (mode 600). Fill in `FACTORY_ADDRESS` (from `/opt/closari/devnet/deploy.log`) and `SITE_ORIGINS` (every origin the site is served from). Give the faucet a key of its own without printing it: delete the empty `FAUCET_PRIVATE_KEY=` line, then `printf 'FAUCET_PRIVATE_KEY=0x%s\n' "$(openssl rand -hex 32)" >> /opt/closari/testnet.env`.
3. Fill `__USER__`, `__REPO__`, `__BUN__` and `__ENV__` in `infra/shared-host/closari-testnet.service`, install it in `/etc/systemd/system/`, then `sudo systemctl daemon-reload && sudo systemctl enable --now closari-testnet`. The log line `testnet gateway started` (`journalctl -u closari-testnet -n 5`) names the faucet's address. A refusal to start is one line that says why.
4. Give the faucet test ETH, from the host: `cast rpc anvil_setBalance <faucet address> 0x21e19e0c9bab2400000 --rpc-url http://127.0.0.1:18545` (10,000 test ETH, close to 200,000 payments). It mints its test USDG itself.
5. Add the two zone lines and the location of `infra/shared-host/nginx-closari-testnet.conf` by hand, then `sudo nginx -t && sudo systemctl reload nginx`.
6. Check from another computer. `eth_chainId` answers `0x7a69`; the other two must answer with error `-32601`:

       rpc() { curl -s https://<domain>/testnet/rpc -H 'content-type: application/json' -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":[]}"; echo; }
       rpc eth_chainId; rpc anvil_nodeInfo; rpc eth_accounts

   `curl -m 5 http://<domain>:18545` must fail to connect.
7. Build the site with `VITE_CLOSARI_CHAIN_ID=31337`, `VITE_CLOSARI_RPC_URL=https://<domain>/testnet/rpc` and `VITE_CLOSARI_FAUCET_URL=https://<domain>/testnet/faucet` (next section).

After `REDEPLOY=1` every balance is gone, the faucet's and the price mirror's too. `deploy.sh` refuses to reset while `closari-testnet` or `closari-price-mirror` runs: stop them with the indexer and the API. Afterwards check `FACTORY_ADDRESS` in `testnet.env` and `mirror.env` (`WITH_M5A=1` writes it), give both keys test ETH again (their addresses stay the same), start the mirror, then the keeper, and the gateway last. The faucet's list of the day starts anew with the new chain.

Switches: `sudo systemctl stop closari-testnet` closes the network to visitors at once and leaves the keeper, the indexer and the API running. An empty `FAUCET_PRIVATE_KEY` and a restart closes the faucet only.

The API's relay is a second way to the chain. On chain 31337 it refuses signed trades of anvil's ten public accounts, whose keys everyone knows.

Watch while it is public: `du -h /opt/closari/devnet/state.json`, `systemctl status closari-devnet closari-testnet` (memory), and `journalctl -u closari-testnet` for `"level":"error"` (a faucet with too little test ETH says so). anvil never forgets a block, so its memory and `state.json` only grow, by about 40 MB and 30 MB a day without visitors (measured on a development machine). Transactions add about four times their size to the file, 180 MB a day at the most with the default `SEND_PER_DAY_TOTAL`, and the whole file is written every minute. A `REDEPLOY=1` starts small again.

#### Real prices on the test network

The price mirror (`closari-price-mirror`, `apps/testnet/src/mirror`) copies every new round of the real Chainlink feeds on chain 4663 to the devnet's stand-in feeds, with the same price and time. The keeper then runs as on the real chain, with `MOCK_ROUNDS=false`. The mirror only reads chain 4663 and writes on chain 31337 only.

1. Copy `infra/shared-host/mirror.env.example` to `/opt/closari/mirror.env` (mode 600), fill in `FACTORY_ADDRESS`, and give it a key of its own as in step 2 above: delete the empty `MIRROR_PRIVATE_KEY=` line, then `printf 'MIRROR_PRIVATE_KEY=0x%s\n' "$(openssl rand -hex 32)" >> /opt/closari/mirror.env`.
2. Fill the placeholders in `infra/shared-host/closari-price-mirror.service` and install it in `/etc/systemd/system/`.
3. **Stop the keeper.** The mirror and a keeper in mock mode must never run together: the keeper would write made-up rounds over the real ones. Do not switch between a bell and the settlement of that day. In the keeper's env file set `MOCK_ROUNDS=false`; nothing else changes.
4. `sudo systemctl daemon-reload && sudo systemctl enable --now closari-price-mirror`. The line `price mirror started` names its address. Give it test ETH: `cast rpc anvil_setBalance <address> 0x21e19e0c9bab2400000 --rpc-url http://127.0.0.1:18545`.
5. Wait for the line `price mirror up to date` (`journalctl -u closari-price-mirror -f`), then start the keeper. At its very start the mirror replaces made-up prices with the real ones; later it only adds rounds.

At a fresh deploy the feeds can start at the real prices, which gives the day that the deploy lists a real reference. A day whose close is not within a factor of 2 of its reference voids. `SOURCE_RPC_URL=<rpc of 4663> bun run --silent testnet:mirror --start-prices NVDA,TSLA,SPY` prints one `CLOSARI_LOCAL_PRICE8_<T>=<price>` line per ticker; put them in the environment of `deploy.sh`.

#### The launch settings on the test network

`CLOSARI_LOCAL_PROFILE=launch` in the environment of `deploy.sh`, with `CLOSARI_LOCAL_TOKENS=NVDA,TSLA,PLTR`, deploys the launch in small: one market per stock ("closes above the price at listing"), here three stocks and 3 test coins per market (the launch itself has six stocks and 2 USDC), bounties of 0.02, 0.01 and 0.01 USDG, fees of 0.25% plus the ramp, pool limits of 500 / 2,000 / 25, each stock's own volatility, and a pool of 100 test USDG that takes anybody's deposits up to 10,000 in all. Without it everything is as before. An unknown name stops the script before it changes anything.

- The timelock ends with a delay of one hour, and nothing waits in it. A later change of a setting is proposed by anvil account 1, waits an hour and is then executed, as during the launch. Listing, trading, settlement, the faucet and the price mirror need no timelock.
- `DeployLocal` lists NVDA's day only; the keeper lists the other stocks. It leaves out early-close days unless its env file says `LIST_EARLY_CLOSE=true`, so after a reset on the evening before one, only NVDA has markets until that day is over.
- The bounty fund starts empty, as in every local deploy: `FeeRouter.fundBounty` fills it.

If the real feed or its RPC does not answer, the mirror writes nothing, tries again after longer pauses (up to 2 minutes) and logs the alert `priceMirrorSilent` after 5 minutes. The prices then stand still. Once it answers again, the mirror catches up round by round, so the last round at or before a bell is there if it is back within the 5 minutes before settlement opens. After a longer silence over a bell the day may settle on the last copied round. Without the mirror and with `MOCK_ROUNDS=false` the days void once the last round is too old.

### Mainnet on the shared host

Mainnet runs on the same host as the devnet and takes its place: the two never run together. `infra/shared-host/production/` holds four units (`closari-mainnet-indexer`, `-api`, `-mcp`, `-keeper`), a database container of their own (`closari-mainnet-postgres`, `127.0.0.1:18633`) and six scripts. The first three have a `--dry-run` that changes nothing and names everything that is missing:

| Script | What it does |
| --- | --- |
| `prepare-mainnet.sh` | Beside the running devnet: a user for each service, the folders, the database, the env files, the gas keys of the keeper and the relayer, the migrations, nginx's files. Serves nothing. Can be run again at any time: it keeps every key, password and setting that exists. `FACTORY_ADDRESS`, `START_BLOCK` and `TOKENS` come from the deployment's record each time |
| `switch-to-mainnet.sh` | Refuses what is not Base, runs every service's `--check`, asks for the chain id, stops the devnet and the public test network, starts mainnet's services, and points nginx at the site last |
| `switch-to-devnet.sh` | The way back |
| `country/update.sh` | Gets this month's country map for nginx ([below](#the-country-map)) |
| `enter-secrets.sh` | For the owner of the alert channel, the backup key and the outside service's account, in a terminal of their own: asks for the webhook's address, the public backup key, the two heartbeat addresses and the registered node's address, shows none, sends one test message to the webhook, tries the node (`try-node.ts`), and saves them. With the word `node` it asks for the node only |
| `on-base.sh` | Runs before each unit starts, also after a reboot: a node, a factory or a deployment of Robinhood Chain keeps the unit down. It reads the settings and the record, and asks nobody, so a provider that is away never stops a restart |

Each service runs as a user of its own (`closari-indexer`, `-api`, `-mcp`, `-keeper`): no login, no sudo, not in the `docker` group, no capability, a read-only file system, a system call filter, and memory limits that stay under 1.5 GB with the database. The env files in `/etc/closari` are root's alone (mode 600): systemd reads them before it changes to the service's user. A service that is broken into can read its own environment, and neither the files nor the environment of the other three. The two keys there, the keeper's and the relayer's, hold gas money only and have no role. No other project's vhost, container or unit is touched.

A code change never authorizes a switch: run this only on the team's go-ahead. [`runbook-host.md`](runbook-host.md) has the same steps for the launch, each as a command with what it must print, and with the times.

**Once, before the launch day**

1. nginx. The site's vhost must take what differs between the two networks from one link. Make `/etc/nginx/closari/devnet/` with three things: `locations.conf` with the `/api/`, `/mcp` and `/testnet/` locations that stand in the vhost today; `headers.conf` with the security headers that its locations repeat (or an `include` of the snippet that holds them), without the `Cache-Control` lines, which stay; and `site`, a link to `/var/www/closari`. Then `sudo ln -s devnet /etc/nginx/closari/active`. In the vhost, replace those lines: `root /etc/nginx/closari/active/site;`, once `include /etc/nginx/closari/active/locations.conf;`, and in every location `include /etc/nginx/closari/active/headers.conf;`. No `/api/`, `/mcp` or `/testnet/` location stays in the vhost: after the switch it would be there twice, and nginx refuses that. `switch-to-mainnet.sh` tests nginx with mainnet's files before it stops anything. `sudo nginx -t && sudo systemctl reload nginx`, and check that the site, `/api/v1/status` and `/testnet/rpc` answer as before.
2. The checkout, in the commit to launch: `sudo install -d -o "$USER" /opt/closari-mainnet /opt/closari-mainnet/bin`, `git clone https://github.com/Closari-dev/Closari.git /opt/closari-mainnet/repo`, `git checkout <commit>` and `bun install --frozen-lockfile --ignore-scripts` in it (no package may run a script of its own on this host), and `install -m 755 "$(readlink -f "$(command -v bun)")" /opt/closari-mainnet/bin/bun`. `prepare-mainnet.sh` then gives all of it to root.
3. `sudo /opt/closari-mainnet/repo/infra/shared-host/production/prepare-mainnet.sh`. Where `KEEPER_PRIVATE_KEY` and `RELAYER_PRIVATE_KEY` are empty it makes them, and it prints the two addresses only: those need the gas money. Then `sudo .../country/update.sh` and `sudo systemctl enable --now closari-country.timer`.
4. Fill in the other empty keys of `/etc/closari/*.env`, in an editor (`sudoedit`), never in a command. `production.env.example` explains each one. The webhook's address and the public backup key come from their owner, in a terminal of their own: `ssh -t <host> sudo /opt/closari-mainnet/repo/infra/shared-host/production/enter-secrets.sh`. It posts one message before it saves the address, and that message must appear in the channel and on a phone.
5. The gas money for six markets a day, on Base: 0.003 ETH for the keeper, 0.001 ETH for the relayer, both to be confirmed by the rehearsal. The settings go with it (`MIN_BALANCE_WEI`, `RELAY_DAILY_GAS_WEI`, `RELAY_MIN_BALANCE_WEI`); a larger launch needs larger ones, and `production.env.example` says how much. If the webhooks were not entered with `enter-secrets.sh`, or to try the saved ones again (no check does that, because a check sends nothing): this posts one message to each and prints the answers (200 or 204).

       sudo infra/shared-host/with-env.sh /etc/closari/keeper.env bash -c 'for u in "$ALERT_WEBHOOK_URL_CRITICAL" "$ALERT_WEBHOOK_URL_WARN"; do
         printf "url = \"%s\"\n" "$u" | curl -sS -o /dev/null -w "%{http_code}\n" -K - -H "content-type: application/json" -d "{\"text\":\"Closari: a test\",\"content\":\"Closari: a test\"}"; done'

6. The backup ([Backups](#backups)), and one run of it: without one the switch refuses.

**After the contracts and the views of the stocks are deployed on Base (chain 8453)**

7. Check out the commit made after `launch:docs`: it has the deploy's `contracts/deployments/8453.json`, and the same views in `packages/core/src/chain.ts`. Put the live site build of that commit (`apps/site/dist`, [build variables](#site-security-headers-and-live-build-variables)) into the checkout, and run `prepare-mainnet.sh` again: it writes the factory, its block and the views (`TOKENS`) into the env files and installs the site. It refuses a record of another chain, and views that differ.
8. `sudo .../switch-to-mainnet.sh --dry-run`, until nothing is `MISSING`.
9. `sudo .../switch-to-mainnet.sh`. It runs each service's own check under its unit's limits, then asks for `8453`. A failure on the way names the way back.
10. From another computer: the site; `https://<domain>/api/v1/status` starts with `"health":"ok"` within a few minutes; `https://<domain>/testnet/rpc` answers 404.

`deploy.sh` refuses to run while a mainnet unit is enabled. An update of mainnet stops the API before the migrations and starts it after the new indexer: the commands are in [`runbook-host.md`](runbook-host.md), "An update while mainnet runs". `deploy.sh` does the same on the test network.

**The way back** is `sudo .../switch-to-devnet.sh`. It starts what ran before the switch, the price mirror before the keeper, and names at the end whatever is not back; run it again once that is fixed. The contracts on Base go on without this host: no keeper of ours settles from then on, and a day that nobody settles within 2 hours of the bell is void. The data of both networks stays where it is, so a second switch goes on from there.

#### The country map

`country/update.sh` turns DB-IP's free "IP to Country Lite" file into a map for nginx, and `closari-country.timer` renews it each month. The data are [IP Geolocation by DB-IP](https://db-ip.com) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/): every page that uses them links back, which the live site does in its footer and its region notice. No account is needed.

- **Where it comes from.** The file is fetched over TLS and compared with the SHA-1 on the publisher's page, which is on another host than the file. That finds a damaged or exchanged file. It does not help against a publisher who is broken into, so the content is checked too: every row, at least 300,000 rows and 200 countries, at most 10% of the public IPv4 addresses without a country, at least 70% as many lines as the map in use, and the right answer for five addresses in the US, in Switzerland and in Germany. The finished map is asked about every row of the file, its first, its last and one address in between: one answer with another country stops it.
- **On a shared host.** The download and the conversion run without rights, in a sandbox that sees none of our settings. nginx gets nothing but lines of an address range with two letters, or with the number of a divided network. A private nginx loads the map and ends again within 100 MB, all workers together; the host's own nginx is reloaded only after `nginx -t`. The variables are named `$closari_country...`, and no other site uses them. If anything is wrong, the old map stays, and the timer posts `countryMapFailed` to the backup's webhook.
- **What it does not know.** The script prints the share of IPv4 addresses without a country. IPv6 is exact to /48, the smallest network that providers give out as a rule: one that several countries share counts as unknown, and the script prints how many rows of the file that concerns (2% in December 2026). nginx looks IPv6 up in two steps, as IPv4 ranges, because its own form for IPv6 would need 29 MB more for each worker at every reload; `convert.ts` and `nginx-country.conf` say how. An unknown address can read, sell and claim, but not buy.
- **Correct a wrong map by hand:** the one before is in `/etc/nginx/closari/country/`. `sudo ln -sfn <its name> /etc/nginx/closari/country/current && sudo nginx -t && sudo systemctl reload nginx`.
- A file that was fetched elsewhere: `sudo .../country/update.sh --from <file.csv.gz>`.

#### Backups

Everything on the chain can be read again from the chain. What cannot are the four tables that only the API writes: the API keys, their stake links, the trade intents and the relays. So there are two kinds of backup, both from `infra/backup/backup.sh`:

| Kind | When | What |
| --- | --- | --- |
| nightly | 02:30 UTC | the API's four tables |
| weekly | Sunday 04:30 UTC | the whole database, a shorter way back than reading the chain again |

A dump goes straight from `pg_dump` into `age`, which encrypts it to a public key, and then over ssh to another host. It is never on a disk in the clear, and the private key is not on this host. Both sides keep 14 days, and the newest two of each kind for ever: a pause, or an empty disk here, never empties the other side. A run that worked writes `/var/lib/closari-backup/last-success` (time, file, size). The launch check wants it younger than 26 hours, and `switch-to-mainnet.sh` makes a new one when it is older: on the devnet's days mainnet's database is stopped, and the timers find nothing to back up. A run that failed posts `backupFailed` to its webhook. A timer that no longer runs says nothing: look at the stamp now and then.

Setup, after `prepare-mainnet.sh` (which installs the units and `/etc/closari/backup.env`):

1. On a computer that is **not** this host: `age-keygen -pq=false -o closari-backup.key` (before age 1.3 without `-pq=false`; the newer post-quantum keys, `age1pq1...`, are not read by the age 1.2 of this host). Keep the file in two safe places. Whoever loses it loses every backup, and whoever has it can read them all. Its public key (`age1...`) goes into `BACKUP_AGE_RECIPIENT`, with `enter-secrets.sh`.
2. On this host: `sudo apt install age rsync`, then `sudo ssh-keygen -t ed25519 -N '' -f /etc/closari/backup/id_ed25519`.
3. On the other host, with another provider: a user of its own with `restrict,command="/usr/bin/rrsync /srv/closari-backup" <the public key>` in its `authorized_keys`. `BACKUP_TARGET` is then `<user>@<host>:./`, where `./` means that folder. A target without a folder is refused: with a key that is not tied it would be the root of the other host. This host can also delete there, so let the other side keep snapshots of the folder that this key cannot reach: somebody who takes this host over must not be able to take the backups along.
4. `ssh-keyscan -t ed25519 <host>` from this host, compare it with the fingerprint that the other provider shows, and write it to `/etc/closari/backup/known_hosts`.
5. Run both once, then start the timers:

       sudo systemctl start closari-backup@nightly && sudo systemctl start closari-backup@weekly
       cat /var/lib/closari-backup/last-success
       sudo systemctl enable --now closari-backup-nightly.timer closari-backup-weekly.timer

   What went wrong is in `journalctl -u closari-backup@nightly -n 30`.

**Without another host that is always on: `BACKUP_TARGET=pull`.** The same encrypted files stay on this host, the newest 14 nightly and 8 weekly ones, and another computer fetches them whenever it is on. This is the weaker way: **if the host's disk dies, everything since the last fetch is lost for good.** That is the API keys, their stake links, the trade intents and the relays; positions, money and results are on the chain. `switch-to-mainnet.sh` says so, with the time of the last fetch, before it asks for the chain id. Each night the host looks at that time, and after 3 days without a fetch it posts `backupNotFetched` (warn) to the backup's webhook, every night until somebody comes. Steps 1 and 5 above stay, `rsync` and steps 2 to 4 are not needed. Instead:

1. On the computer that fetches, a key for this only: `ssh-keygen -t ed25519 -f ~/.ssh/closari_fetch`. It needs no passphrase to run by itself, and whoever steals it gets encrypted files. The public half goes to the operator of the host.
2. On the host: `sudo /opt/closari-mainnet/repo/infra/backup/allow-fetch.sh < closari_fetch.pub`. It makes the user `closari-fetch`, ties the key to `serve.sh`, and sets `BACKUP_TARGET=pull`. That key can list the backups, read them, and say "done". It gets no shell, no other file, no sftp and no forwarding, and it can delete nothing. sshd's configuration is not touched; if it lets only some users in, the script says so.
3. On the other computer, once: `ssh -i ~/.ssh/closari_fetch closari-fetch@<host> list`. Compare the fingerprint that ssh shows with the one that step 2 printed.
4. Fetch, by hand or once a day. Each file's size and SHA-256 are checked; nothing is deleted, there or here.

       powershell -ExecutionPolicy RemoteSigned -File infra\backup\fetch.ps1 -From closari-fetch@<host> -To <folder>     # Windows
       infra/backup/fetch.sh closari-fetch@<host> <folder>                                                            # Linux, macOS

   On Windows once a day, and as soon as possible when the computer was off, in PowerShell:

       $a = New-ScheduledTaskAction -Execute powershell.exe -Argument '-NoProfile -ExecutionPolicy RemoteSigned -File "<repo>\infra\backup\fetch.ps1" -From closari-fetch@<host> -To "<folder>"'
       Register-ScheduledTask -TaskName 'Closari backups' -Action $a -Trigger (New-ScheduledTaskTrigger -Daily -At 12:00) -Settings (New-ScheduledTaskSettingsSet -StartWhenAvailable)

   Keep the private `age` key somewhere else than these files, or have a second copy of it: with both on one disk, that disk is enough to read every backup, and losing it loses both.

Restore. The key stays on the computer it is on, and the dump goes through a pipe:

    age -d -i closari-backup.key <file> | ssh <host> sudo /opt/closari-mainnet/repo/infra/backup/restore.sh <weekly|nightly> closari-mainnet-postgres closari

- **The API's tables only** (the usual case on a new host): `prepare-mainnet.sh` makes an empty, migrated database; restore the nightly backup into it, then start the indexer, which reads the chain again from `START_BLOCK`. That needs an archive RPC. Settings that live in `api_state` start anew: pause the relay again if it was paused.
- **Everything:** restore the weekly backup beside the database that is there, as `closari_restored` (the last word of the command above; `restore.sh` creates it). Nothing is dropped, and the old database stays until the new one has proven itself. When it is complete:

       sudo systemctl stop closari-mainnet-keeper closari-mainnet-mcp closari-mainnet-api closari-mainnet-indexer
       P="sudo docker exec closari-mainnet-postgres psql -X -U postgres -c"
       $P 'alter database closari rename to closari_before' && $P 'alter database closari_restored rename to closari'
       sudo systemctl start closari-mainnet-indexer closari-mainnet-api closari-mainnet-mcp closari-mainnet-keeper

  Is a rename refused because somebody uses the database, wait a few seconds and repeat it: Timescale's worker looks in now and then. The indexer goes on from there. The API's tables are then up to a week old: for newer ones, take the way above. Drop `closari_before` days later, by hand.

`restore.sh` refuses a database that has something in it. CI does all of this on every push: it backs up a filled database, restores both kinds, compares every table, and runs the API's database tests on restored databases. That proves the scripts, not your files: once a quarter, restore the newest weekly file on another computer.

#### What a service checks by itself

`bun run apps/<service>/src/main.ts --check [chain id]` (`indexer`, `api`, `keeper`; for the MCP server `apps/mcp/src/main-http.ts --check`, which reads its settings only) says whether the service would start and could do its work, line by line, and ends with exit code 0 or 1. It looks at the settings, the chain id, the age of the newest block and the factory on every RPC, the contracts behind the factory, the database's schema, the user's rights and the deployment it was filled from, the webhooks' settings, and the gas money of the keeper and the relayer. It sends no transaction, posts to no webhook, writes nothing, opens no port, and shows no setting's value. By hand, with an env file: `infra/shared-host/with-env.sh <env file> bun run apps/api/src/main.ts --check`.

#### The check from outside

Every alert comes from this host. When the host, its network or a node is gone, or the keeper has died while the indexer's node stands still, nobody here says so. An uptime provider must therefore ask from outside, every minute:

- `GET https://<domain>/api/v1/status` must answer 200 within 10 seconds **and contain `"health":"ok"`**. Page the critical channel after 3 failures in a row.
- `GET https://<domain>/` must answer 200.

**Heartbeats.** The answer above comes from the API, and so from this host. `HEARTBEAT_URL` turns the direction round: the indexer calls it when both the monitor and its watch of the timelock have completed a run, and the keeper calls its own after a completed tick, with a plain GET, at most once a minute. A service outside raises the alarm when the calls stop. The setting is optional, https only, and a secret like the webhooks. A call that fails is logged once (`heartbeat failed`) and holds up nothing. `--check` says "no heartbeat" where there is none and sends nothing. [`runbook-host.md`](runbook-host.md), step 4, names a service.

`health` stands at the start of the body. It is `ok`, or it names what is wrong, separated by commas:

| Word | Meaning |
| --- | --- |
| `headOld` | The API's node did not answer, or its newest block is more than 2 minutes old on the wall clock |
| `indexOld` | The newest indexed block is more than 5 minutes old, or there is none |
| `monitorStale` | The monitor's checks, or its watch of the timelock, have completed no run for 5 minutes |
| a code from [Alerts](#alerts) | A critical alert of the indexer, its monitor or the API is open |

The keeper's own alerts go to its webhook only and are not in `health`. A keeper that is gone shows there as `lateSettlement` (10 minutes after the bell) or `nextDayUnlisted` (from 12 hours before the open). A proposal in the timelock (`timelockProposed`) is left out too: it is open for the 48 hours that a planned change waits, and has its own post on the critical webhook. So is a void by the guardian (`guardianVoid`), which is open for a day. On the devnet the age of blocks is not judged.

### Site security headers and live build variables

Every `apps/site` build writes `dist/security-headers.conf`: nginx `add_header ... always;` lines for the Content-Security-Policy and the other headers, produced by `apps/site/security-headers.mjs` (the same builder serves the dev and preview servers). A paper build gets `connect-src 'self'`. A live build adds exactly its API origin, the matching websocket origin and the origins of its nodes, so the file is specific to that build: include it in the vhost in place of the paper lines in `infra/shared-host/nginx-closari.conf` (an `add_header` inside a location replaces the server-level set, so repeat it in every location). The inline theme script is allowed by its SHA-256 hash, which changes if that script changes, so always use the file from the build you publish.

A live build reads these at build time (`VITE_` values are public, never put a secret in them):

| Variable | Meaning |
|---|---|
| `VITE_CLOSARI_API_URL` | `https://<api-host>` of the public API |
| `VITE_CLOSARI_CHAIN_ID` | `8453` (Base), or `31337` for the devnet |
| `VITE_CLOSARI_RPC_URL` | `https://<rpc-host>`. For Base `https://base-rpc.publicnode.com` |
| `VITE_CLOSARI_RPC_FALLBACK_URL` | Optional: a second node, asked when the one before gives no answer. For Base `https://mainnet.base.org` |
| `VITE_CLOSARI_FACTORY` | `MarketFactory` address |
| `VITE_CLOSARI_FAUCET_URL` | Optional, chain 31337 only: the test network's faucet, on the same origin as the RPC URL |
| `VITE_CLOSARI_EXPLORER_URL` | Optional explorer base URL |
| `VITE_CLOSARI_BUILDER` | Optional builder address |
| `VITE_WALLETCONNECT_PROJECT_ID` | Reserved, unused in M5b |

Without the four required values the build is a paper build. The `deploy-site` workflow and `deploy.sh` still build the paper site; publishing a live build is a separate, deliberate step that needs the M5a API running.

## Later milestones

The MCP server (M6) is added to `docker-compose.yml` with its image pinned by digest. M5a dropped Redis: `LISTEN/NOTIFY` feeds the stream and rate limits are in-process (a shared store is an M8 item). Keeper and relayer secrets live only in the host's environment files, never in the repo (Backend §10).
