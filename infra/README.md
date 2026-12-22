# Closari on the OVH VPS

Nothing here runs until someone with access does the steps below. M1 serves only the static site; services join in M4–M6.

## One-time VPS setup (Ubuntu 24.04+)

1. Create a non-root `deploy` user with SSH-key login only:
   `adduser --disabled-password deploy && install -d -m 700 -o deploy -g deploy /home/deploy/.ssh`, then write the CI deploy public key to `/home/deploy/.ssh/authorized_keys` and run `chown deploy:deploy /home/deploy/.ssh/authorized_keys && chmod 600 /home/deploy/.ssh/authorized_keys` (sshd's StrictModes rejects looser ownership or modes). In `/etc/ssh/sshd_config` set `PasswordAuthentication no` and `PermitRootLogin no`, then `systemctl reload ssh`.
   **Before reloading sshd or enabling ufw, confirm in a second terminal that a new SSH login as `deploy` works, and keep the root session open until then.**
2. Firewall: `ufw default deny incoming && ufw allow 22/tcp && ufw allow 80/tcp && ufw allow 443/tcp && ufw allow 443/udp && ufw enable`.
3. Updates and brute-force protection: `apt install unattended-upgrades fail2ban && dpkg-reconfigure -plow unattended-upgrades`.
4. Docker Engine + Compose plugin from Docker's apt repository; add `deploy` to the `docker` group.
5. `mkdir -p /srv/closari/site /srv/closari/infra && chown -R deploy: /srv/closari`.
6. Copy `infra/docker-compose.yml`, `infra/Caddyfile` and an `infra/.env` (from `.env.example`, with the real domain) to `/srv/closari/infra/`.
7. Point the domain's A/AAAA records at the VPS, then `cd /srv/closari/infra && docker compose up -d`. Caddy obtains TLS automatically.

## Deploying the site

GitHub → Actions → `deploy-site` → Run workflow. It needs these repository secrets (Settings → Secrets and variables → Actions):

| Secret | Value |
|---|---|
| `VPS_HOST` | VPS hostname or IP |
| `VPS_USER` | `deploy` |
| `VPS_SSH_KEY` | private key whose public half is in `deploy`'s `authorized_keys` |
| `VPS_KNOWN_HOSTS` | output of `ssh-keyscan -t ed25519 <VPS_HOST>` (pins the host key) |

The workflow builds `apps/site`, rsyncs `dist/` to `/srv/closari/site/` and reloads Caddy. Roll back by re-running it on an earlier commit.

## Shared host (existing nginx on 80/443)

On a host where another web server already owns ports 80/443, skip the Caddy stack and use `infra/shared-host/`:

1. Install Bun at the version in `.bun-version` for the deploying user; that user needs sudo, and the host needs nginx and certbot.
2. `sudo install -d -o $USER /opt/closari && git clone --recurse-submodules https://github.com/Panda-Dev-WEB3/Closari.git /opt/closari/repo`
3. Point the domain at the host, then `/opt/closari/repo/infra/shared-host/deploy.sh <domain>`.

The script installs Foundry v1.8.1 under `/opt/closari/toolchain`, builds, publishes `apps/site/dist` to `/var/www/closari`, adds an nginx vhost (certbot adds TLS on first install), and runs `closari-devnet.service`: anvil on `127.0.0.1:18545` (never exposed), with the contracts deployed once by `DeployLocal.s.sol` (the real pool, fee router, token, staking, oracle, factory and `LMSRMarket`; the pool is seeded with 300,000 test USDG; each token gets a mock Chainlink proxy with one round at deploy time; addresses in `/opt/closari/devnet/deploy.log`). To update, `git pull` and run the script again.

anvil persists the chain in `/opt/closari/devnet/state.json`, so a plain re-run keeps the existing deployment: the deployer nonce is already above 0 and the deploy step is skipped. After a contract change, run `REDEPLOY=1 /opt/closari/repo/infra/shared-host/deploy.sh <domain>`. It stops `closari-devnet`, deletes `state.json`, starts the service again, waits for the RPC and deploys the current contracts. Every devnet address and balance is reset.

### Keeper on the devnet

The keeper (`apps/keeper`) runs the daily cycle against the devnet with `MOCK_ROUNDS=true`: it writes mock Chainlink rounds to each token's `MockProxy` (a walk within 2% of the day's reference, with a round 30 s before the bell) and settles each day with `settleClose(token, dayId, roundId)`. `deploy.sh` does not install it. `MOCK_ROUNDS` works on the anvil devnet (chain 31337) only; the keeper refuses it on any other chain. `PRICE_SOURCE` and `HERMES_URL` are retired: the keeper ignores them and logs a warning when an env file still sets them.

1. Copy `infra/shared-host/keeper.env.example` to a file outside the repository (mode 600) and fill in `KEEPER_PRIVATE_KEY` (an anvil test key with no role) and `FACTORY_ADDRESS` (from `devnet/deploy.log`). For several tokens, redeploy the devnet with `CLOSARI_LOCAL_TOKENS=NVDA,TSLA,SPY` in the environment of `deploy.sh`.
2. Fill `__USER__`, `__REPO__`, `__BUN__` and `__ENV__` in `infra/shared-host/closari-keeper.service`, install it in `/etc/systemd/system/`, then `sudo systemctl enable --now closari-keeper`.
3. Logs are JSON lines: `journalctl -u closari-keeper -f`. Alert lines have `"level":"error"` and an `alert` key; set `ALERT_WEBHOOK_URL` to forward them.

Gas: the keeper's end-to-end run writes its figures to `apps/keeper/gas-report.local.json`, and `security/triage.md` records the measured `settleClose` and `listDay` gas; a day for 12 tokens is about 12 × (`listDay` + `settleClose` + `settleMarkets`) + 7 × 12 × (`distribute` or `sweep`) + claims. A hot spare is the same service with its own key and `ACTION_DELAY_SECONDS=20`, installed under its own unit name (for example `closari-keeper-spare.service`) with its own env file. A spare on the same host shares the primary's failure domain (host, network, RPC): prefer separate infrastructure.

### Indexer and API (M5a)

The indexer (`apps/indexer`) ingests every Closari event into Postgres 16 + TimescaleDB, keeps derived tables, builds settlement proof bundles and runs the monitor; the API (`apps/api`) serves `/v1` (REST), `/trpc` and `WS /v1/stream` on `127.0.0.1:18620`. Neither is installed by a plain `deploy.sh` run.

1. `WITH_M5A=1 /opt/closari/repo/infra/shared-host/deploy.sh <domain>` (the deploy user needs Docker access; the script checks and says so) starts the `closari-postgres` container (published on `127.0.0.1:18632` only, 512 MB with no extra swap, explicit worker limits), reading the superuser password from a bind-mounted file, creates the `closari_indexer` and `closari_api` roles with random passwords, writes `/opt/closari/indexer.env` and `/opt/closari/api.env` (mode 600; `FACTORY_ADDRESS`, `START_BLOCK` and, on the devnet, the relayer's anvil test key), places Permit2's code on the devnet and applies the migrations as `closari_indexer`. On a devnet that already runs contracts deployed before M5a, make the first install `REDEPLOY=1 WITH_M5A=1 /opt/closari/repo/infra/shared-host/deploy.sh <domain>`: it resets the chain and deploys the current contracts, and `indexer.env` and `api.env` get the `FACTORY_ADDRESS` and `START_BLOCK` of that deployment. The addresses can change: copy the new factory from `/opt/closari/devnet/deploy.log` into the env files that the script does not write (keeper, MCP). No secret is ever passed as a command argument: passwords live in `/opt/closari/m5a/*.password` and the env files (all mode 600) and reach Postgres through a file and stdin. An existing but stopped `closari-postgres` is started again. It never touches other containers or vhosts.
2. Dry run before enabling the units, each command in a subshell so the env file stays out of your shell:

       (set -a; . /opt/closari/indexer.env; set +a; bun run db:migrate)           # as closari_indexer: "schema version 3"
       (set -a; . /opt/closari/indexer.env; set +a; timeout 120 bun run apps/indexer/src/main.ts)  # its first catch-up; timeout stops it
       (set -a; . /opt/closari/api.env; set +a; NODE_ENV=production timeout 30 bun run apps/api/src/main.ts) &
       sleep 5; curl -s http://127.0.0.1:18620/v1/status

   `db:migrate` must report the schema version without an error (a permission error means the database or its
   `public` schema is not owned by `closari_indexer`). The API has no check-only mode: it starts in the foreground and
   the `timeout` stops it. A start-up failure (configuration, an older schema, an unreachable RPC or database) is one
   JSON line with exit code 1. `/v1/status` must show `indexer.cursor` near the head, `schemaVersion` 3 and no open
   critical alert.

   `RPC_ARCHIVE` (in `indexer.env`, see `infra/shared-host/indexer.env.example` and `apps/indexer/README.md`) says
   whether the primary RPC serves historical state, which settlement records need for level 3. Unset, the indexer
   probes it at start; `true` or `false` overrides the probe. On chain 4663 a non-archive RPC refuses to start
   unless `RPC_ARCHIVE=false` is set explicitly.
3. Fill `__USER__`, `__REPO__`, `__BUN__` and `__ENV__` in `closari-indexer.service` and `closari-api.service`, install both in `/etc/systemd/system/`, first check that no dry-run process is left (`pgrep -fa 'apps/(indexer|api)/src/main.ts'` prints nothing), then `sudo systemctl enable --now closari-indexer closari-api`. Start the indexer first: it migrates; the API refuses an older schema.
4. Add the two locations of `infra/shared-host/nginx-closari-api.conf` (and the one-line `map` it names, in the `http` context) to the site's HTTPS server block by hand, copying any server-level `add_header` lines into them, `sudo nginx -t && sudo systemctl reload nginx`. Check: `curl -s https://<domain>/api/v1/status` shows the cursor at the head and no open critical alert.
5. To reset the devnet (`REDEPLOY=1`), stop the services first: `sudo systemctl stop closari-indexer closari-api`. `deploy.sh` refuses `REDEPLOY=1` while either unit is active. Then run `REDEPLOY=1 WITH_M5A=1 /opt/closari/repo/infra/shared-host/deploy.sh <domain>`: the env files get the new factory and start block and the indexer resets its chain tables (`bun run indexer -- --reset`). Afterwards `sudo systemctl start closari-indexer closari-api`.
6. A reorg deeper than `REORG_WINDOW` stops ingestion with the critical alert `reorgBeyondWindow`; after checking the chain, `set -a; . /opt/closari/indexer.env; set +a; bun run indexer -- --resync-from <block>` rewinds there and lifts the stop.
7. Relay kill switch: `set -a; . /opt/closari/api.env; set +a; bun run --cwd apps/api relay:pause` (and `relay:resume`), or `RELAY_ENABLED=false` in the env file and a restart. The API also pauses itself after 5 consecutive reverted relays or when the relayer's balance falls below `RELAY_MIN_BALANCE_WEI`, with an alert.
8. Alerts: JSON log lines with `"level":"error"` and an `alert` key (`journalctl -u closari-indexer -f`, `journalctl -u closari-api -f`), the `alerts` table, and `GET /api/v1/status` (open alerts and those resolved in the last 7 days). Set `ALERT_WEBHOOK_URL` to forward them (once per key per hour). The settlement-record and feed alerts (`proofLevelShortfall`, `proofLevelSameBlock`, `proofLevelStuck`, `proofBuildFailing`, `feedUnreadable`, `feedStale`, `feedPhaseChange`, `feedAccessController`, `feedStepAboveBand`) are described in `apps/indexer/README.md`, which also gives the SQL that re-queues a record stopped by `proofLevelStuck`.

#### Devnet redeploy after the Chainlink settlement change (M8s)

M8s changed the contracts (`DeployLocal` deploys `MockProxy` feeds and no Pyth, so every devnet address changes) and the database (migration `0002` empties the indexer's chain tables; schema version 3). A code change never authorises a deploy: run this only on the user's go-ahead, after the branch is merged. As the deploy user:

1. Update the checkout: `cd /opt/closari/repo && git fetch origin && git checkout main && git pull --ff-only && bun install --frozen-lockfile`.
2. Stop every Closari service: `sudo systemctl stop closari-keeper closari-mcp closari-api closari-indexer`.
3. Redeploy the contracts: `CLOSARI_LOCAL_TOKENS=NVDA,TSLA,SPY REDEPLOY=1 WITH_M5A=1 /opt/closari/repo/infra/shared-host/deploy.sh <domain>`, then read the new factory with `grep -oE 'factory +0x[0-9a-fA-F]{40}' /opt/closari/devnet/deploy.log | tail -1`. Do not start it between 09:20 and 16:00 ET on a trading day (13:00 on an early-close day): a day can be listed only before its session opens, so the deploy finds none then. The script checks this before it resets the chain, with ten minutes to spare for the deploy, and stops without a reset. It also builds the paper site and publishes it to `/var/www/closari`, over a live build if one is there. The script resets the chain, deploys with on-demand mining, writes the new `FACTORY_ADDRESS` and `START_BLOCK` into `indexer.env` and `api.env`, applies the migrations (`0002` included) as `closari_indexer` and resets the indexer's chain tables.
4. Edit the keeper's env file (outside the repository): delete `PRICE_SOURCE` (and any `HERMES_*` line), add `MOCK_ROUNDS=true`, and set `FACTORY_ADDRESS` to the new factory. If `TOKENS` or `START_BLOCK` is set there, delete the line or give it the new deployment's value: both still name the old chain.
5. In the MCP env file, set `CLOSARI_FACTORY` (and `CLOSARI_START_BLOCK`) to the new deployment if recovery mode is configured there.
6. In `indexer.env`, set `RPC_ARCHIVE=false` for this devnet: anvil keeps the state of about the last 4,000 blocks only, less than six hours at one block every 5 s. `true` is for an RPC that serves the state of every block since `START_BLOCK`.
7. Rebuild the indexer database from `START_BLOCK` before the new API serves: start the indexer alone (`sudo systemctl start closari-indexer`) and wait until its log shows the catch-up near the head (`journalctl -u closari-indexer -f`). A database that still holds a row of the retired UP/DOWN kind (kind 2) from the old deployment breaks `markets.list`, so the API must never serve the old tables; step 3's reset and migration `0002` empty them.
8. Start the rest: `sudo systemctl start closari-api closari-keeper closari-mcp`, then `journalctl -u closari-keeper -n 50 --no-pager` and `curl -s http://127.0.0.1:18620/v1/status | head -c 600`.
9. Check: `schemaVersion` is 3, the cursor is near the head, and no critical alert is open. Five minutes after the next bell, when settlement opens, the keeper log shows `settleClose` for each token, and `/v1/settlements/NVDA/<date>` serves a record at level 1 or above. A live site build must point at the new factory (`VITE_CLOSARI_FACTORY`); publishing it stays a separate step.

Memory: Postgres 512 MB plus 384 MB per unit keeps M5a near 1.3 GB at most. On a shared host the footprint stays this small on purpose: the container has a memory limit, `max_connections=30` and explicit worker limits (`max_worker_processes=8`, `timescaledb.max_background_workers=2`), and only `closari-*` containers and units are touched.

#### Proxy headers and trust

- The API reads the client address (`X-Real-IP`) and the country, region and ASN headers only from peers in `TRUSTED_PROXY_CIDRS`; `X-Forwarded-For` is never used. **The proxy must overwrite all four on every request** so a client's copy cannot pass through: `infra/shared-host/nginx-closari-api.conf` sets `X-Real-IP` to `$remote_addr` and the three geo headers to empty, and the Caddyfile does the same with `header_up X-Real-IP {remote_host}` and `header_up -X-Closari-…`. Never replace one of those lines with a pass-through.
- The default `TRUSTED_PROXY_CIDRS` is loopback (`127.0.0.1/32,::1/128`). On a shared host that makes **every local process a trusted proxy**: any of them can send its own `X-Real-IP` or country header. That is acceptable only while the host runs nothing hostile; otherwise narrow the list to the proxy's own address, and keep the API on loopback. In Compose it is Caddy's fixed address (`172.30.18.10/32`) and the API listens on the private network only.
- IPv6: the site's HTTPS server block must listen on `[::]:443` as well, and the domain's AAAA record must point at the host. IPv6 clients are rate-limited per `/64`.
- Do not log `Sec-WebSocket-Protocol` (nor `Authorization`) in any proxy access log: a browser client sends its API key in it. nginx's `combined` format does not log them, and the Caddyfile deletes them from its JSON access log. `/api/v1/stream` is proxied with the WebSocket upgrade headers and a one-hour read timeout.
- This host has no geo source, so the country header is empty and, in `GEOFENCE_MODE=header`, a missing country passes. The geofence is a mitigation, not a defence. Set the headers from a GeoIP lookup when one exists.

#### Database ownership and roles (production)

- **Who migrates.** The indexer applies the migrations at start (`bun run db:migrate` does the same by hand), under an advisory lock, always as `closari_indexer`. That role owns the database and the `public` schema, so it owns every table and Timescale object it creates, and the migration's `ALTER DEFAULT PRIVILEGES` (which only covers objects created by the migrating role) gives `closari_api` `SELECT` on every later table. Never run migrations as a superuser: the tables would then belong to it and later migrations by the indexer would fail.
- **Roles and privileges.** Ops create the two roles (`deploy.sh` on the shared host, `postgres-init/10-roles.sh` in Compose); the migration only grants to roles that exist and warns when one is missing. `closari_indexer` writes the chain tables and holds `CREATE` on `public`. `closari_api` reads everything, writes only `api_keys`, `api_key_links`, `trade_intents`, `relays`, `alerts` and `service_state`, and has **no `CREATE` privilege**: it can neither create nor alter tables. Check with `\dp` and `\dn+ public` after the first start.
- **The extension** is created by a superuser once (`CREATE EXTENSION timescaledb`), by `deploy.sh` or the init script, before the first migration.
- **A database created before the last `0000_init` change must be reset.** `0000_init.sql` was edited in place while M5a was in review, and migrations are recorded by name, so an older database is not updated. Drop and recreate it (`DROP DATABASE closari`, recreate it, roles and extension as above) and let the indexer re-ingest from `START_BLOCK`. Nothing is deployed to a production chain yet, so no data is lost this way; once one is, schema changes become new numbered migrations only.

#### Devnet clock

On the devnet, anvil mines a block every 5 s and the chain clock is synced to wall time, so the `price_1m` aggregate refreshes normally. After a devnet restart or a long stop the chain's time can fall behind the wall clock, and the aggregate then waits for blocks "from the past". Resync it, then mine one block:

    cast rpc evm_setNextBlockTimestamp "$(date +%s)" --rpc-url http://127.0.0.1:18545 && cast rpc evm_mine --rpc-url http://127.0.0.1:18545

#### Settlement evidence

The offline verifier needs no trust anchors. A settlement bundle is Chainlink round evidence (the close round, the round after it or the phase evidence, the latest round at settlement, the guard values and the markets), all public chain data. Level 1 checks the rule on the bundle alone, level 2 re-reads the rounds through any RPC, and level 3 reads the feed and the token at the settlement block, which needs the indexer's primary RPC to serve historical state.

#### Docker Compose stack (dedicated VPS)

`docker-compose.yml` also runs `postgres`, `indexer` and `api` next to Caddy, with `/api/*` routed to the API. Put the three passwords in `infra/.env` (random hex), set `RPC_URL` in `indexer.env` and `api.env` to an address the containers can reach (`127.0.0.1` inside a container is the container itself, not the host), run `chmod 600 infra/.env infra/indexer.env infra/api.env`, create `indexer.env` and `api.env` beside it from the shared-host templates (leave out `DATABASE_URL`, `API_HOST`, `API_PORT` and `TRUSTED_PROXY_CIDRS`, which Compose sets), and clone the repository to `/srv/closari/repo` with `bun install --frozen-lockfile` run on the host. `postgres-init/10-roles.sh` runs only on an empty data volume. IPv6: with Docker's default setup, IPv6 clients reach Caddy through the userland proxy and all appear as one address, so they share one rate bucket (and `X-Real-IP` is that address). Enable IPv6 in the Docker daemon (`ipv6` and `ip6tables`) to give them their own addresses, or accept the shared bucket.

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

If the real feed or its RPC does not answer, the mirror writes nothing, tries again after longer pauses (up to 2 minutes) and logs the alert `priceMirrorSilent` after 5 minutes. The prices then stand still. Once it answers again, the mirror catches up round by round, so the last round at or before a bell is there if it is back within the 5 minutes before settlement opens. After a longer silence over a bell the day may settle on the last copied round. Without the mirror and with `MOCK_ROUNDS=false` the days void once the last round is too old.

### Site security headers and live build variables

Every `apps/site` build writes `dist/security-headers.conf`: nginx `add_header ... always;` lines for the Content-Security-Policy and the other headers, produced by `apps/site/security-headers.mjs` (the same builder serves the dev and preview servers). A paper build gets `connect-src 'self'`. A live build adds exactly its API origin, the matching websocket origin and its RPC origin, so the file is specific to that build: include it in the vhost in place of the paper lines in `infra/shared-host/nginx-closari.conf` (an `add_header` inside a location replaces the server-level set, so repeat it in every location). The inline theme script is allowed by its SHA-256 hash, which changes if that script changes, so always use the file from the build you publish.

A live build reads these at build time (`VITE_` values are public, never put a secret in them):

| Variable | Meaning |
|---|---|
| `VITE_CLOSARI_API_URL` | `https://<api-host>` of the public API |
| `VITE_CLOSARI_CHAIN_ID` | `4663`, or `31337` for the devnet |
| `VITE_CLOSARI_RPC_URL` | `https://<rpc-host>` |
| `VITE_CLOSARI_FACTORY` | `MarketFactory` address |
| `VITE_CLOSARI_FAUCET_URL` | Optional, chain 31337 only: the test network's faucet, on the same origin as the RPC URL |
| `VITE_CLOSARI_EXPLORER_URL` | Optional explorer base URL |
| `VITE_CLOSARI_BUILDER` | Optional builder address |
| `VITE_WALLETCONNECT_PROJECT_ID` | Reserved, unused in M5b |

Without the four required values the build is a paper build. The `deploy-site` workflow and `deploy.sh` still build the paper site; publishing a live build is a separate, deliberate step that needs the M5a API running.

## Later milestones

The MCP server (M6) is added to `docker-compose.yml` with its image pinned by digest. M5a dropped Redis: `LISTEN/NOTIFY` feeds the stream and rate limits are in-process (a shared store is an M8 item). Keeper and relayer secrets live only in the host's environment files, never in the repo (Backend §10).
