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

The script installs Foundry v1.8.1 under `/opt/closari/toolchain`, builds, publishes `apps/site/dist` to `/var/www/closari`, adds an nginx vhost (certbot adds TLS on first install), and runs `closari-devnet.service`: anvil on `127.0.0.1:18545` (never exposed), with the contracts deployed once by `DeployLocal.s.sol` (the real pool, fee router, token, staking, oracle, factory and `LMSRMarket`; the pool is seeded with 300,000 test USDG; the up and down markets are skipped when it is deployed after the session has opened; addresses in `/opt/closari/devnet/deploy.log`). To update, `git pull` and run the script again.

anvil persists the chain in `/opt/closari/devnet/state.json`, so a plain re-run keeps the existing deployment: the deployer nonce is already above 0 and the deploy step is skipped. After a contract change, run `REDEPLOY=1 /opt/closari/repo/infra/shared-host/deploy.sh <domain>`. It stops `closari-devnet`, deletes `state.json`, starts the service again, waits for the RPC and deploys the current contracts. Every devnet address and balance is reset.

### Keeper on the devnet

The keeper (`apps/keeper`, M4) runs the daily cycle against the devnet with `PRICE_SOURCE=mock`: it builds MockPyth updates from each day's listing price and posts mock Chainlink rounds, so no Hermes key is needed. `deploy.sh` does not install it.

1. Copy `infra/shared-host/keeper.env.example` to a file outside the repository (mode 600) and fill in `KEEPER_PRIVATE_KEY` (an anvil test key with no role) and `FACTORY_ADDRESS` (from `devnet/deploy.log`). For several tokens, redeploy the devnet with `CLOSARI_LOCAL_TOKENS=NVDA,TSLA,SPY` in the environment of `deploy.sh`.
2. Fill `__USER__`, `__REPO__`, `__BUN__` and `__ENV__` in `infra/shared-host/closari-keeper.service`, install it in `/etc/systemd/system/`, then `sudo systemctl enable --now closari-keeper`.
3. Logs are JSON lines: `journalctl -u closari-keeper -f`. Alert lines have `"level":"error"` and an `alert` key; set `ALERT_WEBHOOK_URL` to forward them.

Gas: the M4 end-to-end run measured the figures in `security/triage.md` ("Gas (M4)"); a day for 12 tokens is about 12 × (`listDay` + `recordOpen` + `submitClose` + `settleMarkets`) + 8 × 12 × (`distribute` or `sweep`) + claims. A hot spare is the same service with its own key and `ACTION_DELAY_SECONDS=20`, installed under its own unit name (for example `closari-keeper-spare.service`) with its own env file. A spare on the same host shares the primary's failure domain (host, network, RPC): prefer separate infrastructure.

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

## Later milestones

Postgres 16 + TimescaleDB, Redis, indexer, API and MCP are added to `docker-compose.yml` in M5–M6 with images pinned by digest; the M4 keeper needs neither a database nor Redis. Keeper and Hermes secrets live only in the VPS environment, never in the repo (Backend §10).
