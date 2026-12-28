# Runbook: Closari MCP server

For the operator of the hosted MCP endpoint (`apps/mcp`, `closari-mcp.service`). Install steps are in `infra/README.md`, "MCP server (M6)". Agent-side recovery is in `apps/mcp/README.md`. User-side recovery, with no Closari service, is in `docs/keep-access-to-your-funds.md`.

The server is stateless and holds no keys and no funds. It calls the Closari API (`CLOSARI_API_URL`, default `http://127.0.0.1:18620`) for every tool that has an API path. It reads the chain only when `CLOSARI_RPC_URL` and `CLOSARI_FACTORY` are set: for the chain-only tools (`closari_build_unstake`, `closari_recovery_info`) in every mode, for the pool's LP share decimals in `closari_build_lp_withdraw`, for the Chainlink feed in `closari_get_settlement` (at most 5 seconds per call; without an answer the record is checked on its own), and for the exits in recovery mode or after an `auto` fallback.

A hosted endpoint should normally leave `CLOSARI_RPC_URL` and `CLOSARI_FACTORY` unset. Recovery mode is meant to run locally, for the user, on their own computer and against their own RPC (`docs/keep-access-to-your-funds.md`). If an operator sets them on a hosted endpoint, its RPC quota is shared by all callers, and one caller's long scan can make others wait (each waits at most 30 seconds, then gets `CHAIN_UNAVAILABLE`). Every command below uses placeholders where a value is yours to fill in.

## Facts to know

| Item | Value |
|---|---|
| Unit | `closari-mcp.service`: `Restart=always`, `RestartSec=5`, `MemoryMax=256M`, `EnvironmentFile=` outside the repository |
| Listener | `MCP_HOST:MCP_PORT`, default `127.0.0.1:18640`. nginx proxies `/mcp` to it |
| Endpoints | `POST /mcp` and `GET /healthz`. Any other path gives 404 |
| Liveness | `curl -s http://127.0.0.1:18640/healthz` gives `{"ok":true}` |
| Logs | JSON lines on stderr, read with `journalctl -u closari-mcp`. A tool line holds the tool name, `ms` and the result code. No tool arguments, signatures, API keys or URLs are logged. The RPC URL is never logged |
| State | None. A restart loses only the calls that were in flight, and the chain reader's cached scan of the factory (it is read again on the next recovery-mode call) |
| Upstream | The Closari API (`curl -s http://127.0.0.1:18620/v1/status`) and, when configured, an RPC for the chain |

## 1. Crash or hang

Symptoms: `/healthz` does not answer, nginx gives 502 on `/mcp`, or agents time out.

1. Check the service and its recent log:

   ```
   systemctl status closari-mcp
   journalctl -u closari-mcp --since "-15 min"
   ```

2. Check liveness on the loopback port:

   ```
   curl -s http://127.0.0.1:18640/healthz
   ```

   A healthy server answers `{"ok":true}`. If the port gives nothing, or the service is stuck, restart it:

   ```
   sudo systemctl restart closari-mcp
   ```

3. Check liveness again, then list the tools through the proxy with any MCP client and confirm that 22 tools come back.

Notes.

- `Restart=always` with `RestartSec=5` restarts the process by itself after a crash or after it is killed for passing `MemoryMax=256M`. A hang is not a crash: restart it by hand.
- A start-up configuration error is not a hang. The process prints one line that names the variable (for example `CLOSARI_API_KEY is for stdio only`) and exits with status 1. systemd then restarts it every 5 seconds, so the log repeats that line. Fix the env file named in the unit's `EnvironmentFile=` and restart. Values are never printed.
- A restart is safe at any time. The server keeps no session, no queue and no key. A client's call that was in flight gets an error and must be repeated by the client (see section 2 for relays).
- If memory is the cause, `journalctl` shows the kill. Look for a client sending very large or very frequent calls. Request bodies above 256 KiB are refused already.

## 2. Dropped transports

Streamable HTTP.

- The endpoint is stateless and works per request. There are no session ids, nothing is resumed on the server, and no event store exists. A `GET` or `DELETE` on `/mcp` from a 2025-era client gets `405`, which is correct.
- After a dropped connection the client reconnects and initializes again. Nothing needs to be done on the server.
- A dropped event stream during a long call cannot be resumed. The client repeats the call.
- Reads and builds are safe to repeat: they change nothing. Quotes, positions and market reads can be asked again.
- A relay (`closari_relay_signed_trade`) needs care. The server never repeats a relay by itself. If the connection dropped after the call was sent, the client calls `closari_get_intent_status` with the `intentId` before it sends anything again. A signed intent executes at most once on chain, and a repeated relay of the same intent gives the intent's status as a success, but a check tells the client what happened.
- A `403` on `/mcp` means the Host header (or an Origin header, when one is sent) is not in `MCP_ALLOWED_HOSTS` or `MCP_ALLOWED_ORIGINS`. Add the public host name (`<public-mcp-host>`) to the env file and restart.

stdio.

- There is no service to run. The client starts the process, and the client restarts it if it exits.
- A configuration error exits with status 1 and one stderr line that names the variable. Fix the variable in the client's config.
- stdout carries the protocol. Logs go to stderr only.

## 3. Upstream API or RPC down, or rate-limited

Begin by finding out which side is failing. A tool result is an error with `isError: true` and the text `<CODE>: <message>`.

| Code | Meaning | What to do |
|---|---|---|
| `API_UNREACHABLE` | The API could not be reached (network error) | Check the API: `curl -s http://127.0.0.1:18620/v1/status`, then the API service. The server retries a read once, 250 ms later, on a network error or on a 502 or 503 answer. It never retries a build, relay, claim or key creation |
| `API_TIMEOUT` | The API did not answer within `CLOSARI_API_TIMEOUT_MS` (default 15000) | Same checks. A timeout is not retried |
| `API_BAD_RESPONSE` | The answer was not the API's envelope, or `meta.apiVersion` is not "1" | A proxy error page is the usual cause. Also check that the API and this release are the same version |
| `RATE_LIMITED` | The API's limit for this caller | See below |
| `CHAIN_UNAVAILABLE` | The RPC could not be read (recovery mode, or a chain-only tool), or a call waited more than 30 seconds behind another caller's chain scan | Use another RPC (below), or leave the chain unset on a hosted endpoint |
| `INDEXER_BEHIND`, `UPSTREAM_RPC` | The API's own codes, passed through | Look at the API and its indexer |

**API down, chain configured.** With `CLOSARI_MODE=auto` (the default) and both `CLOSARI_RPC_URL` and `CLOSARI_FACTORY` set in the env file, the server falls back to the chain when the API is unreachable, times out, or a gateway answers for it with 502, 503 or 504. After a fallback it skips the API for 60 seconds, for every caller of the process. Buys ignore that skip: a buy always tries the API and gives `RECOVERY_EXITS_ONLY` only when its own attempt finds the API down. Exits then keep working from the chain: positions, claims, LP payout claims, LP withdrawals, unstaking, sells on a market that still trades, and `closari_recovery_info`. A tool with no chain path (for example `closari_get_market`) still calls the API in `auto` mode, so it gives `API_UNREACHABLE` or `API_TIMEOUT`. `RECOVERY_UNSUPPORTED` appears only when `CLOSARI_MODE` is `recovery`. Chain-built results then start with "[recovery mode]" and carry `mode: "recovery"`. Without the chain settings, `auto` has nothing to fall back to and the API errors pass through.

Tell users that they do not depend on this endpoint. They can run recovery mode on their own computer against a node that gives event logs, as `docs/keep-access-to-your-funds.md` explains. Say so in any status notice.

**RPC down.** `CHAIN_UNAVAILABLE` means the configured RPC failed, timed out, or refused a log range. The node has to answer `eth_getLogs` over many blocks: `https://base-rpc.publicnode.com` does, and `https://mainnet.base.org` refuses. Change `CLOSARI_RPC_URL` in the env file to another RPC and restart. Set `CLOSARI_START_BLOCK` to the factory's deployment block. A scan from block 0 is slow on a public RPC and can time out. The RPC URL can hold a provider key, so it stays in the env file and out of tickets and logs.

**Rate limits.** The MCP server has no limits of its own. The API limits per client IP and per API key, so the limit a caller sees depends on the address the API receives. Two hops must both be trusted:

- nginx to MCP: the server believes `X-Real-IP` (only that header, and only a valid IP address) and the country, region and ASN headers only from a peer in `MCP_TRUSTED_PROXY_CIDRS` (default loopback). The nginx block overwrites the geo headers with its own values.
- MCP to API: the server forwards them to the API, and the API accepts them only from a peer in its own `TRUSTED_PROXY_CIDRS`. On the shared host both use loopback, which the API trusts by default. If the MCP server runs on another host, add its address to the API's list. Otherwise every hosted caller looks like the MCP host, shares one bucket and is limited together, and the geofence sees the MCP host, not the caller.

A hosted caller sends its own `Authorization: Bearer cls_...` header, which is forwarded. The operator holds no server-wide key. A caller who is rate-limited can make a free key with `closari_create_api_key`.

## 4. Rotating an API key

- **stdio.** The key is `CLOSARI_API_KEY` in the MCP client's config. Create a new key (`closari_create_api_key`, or `POST /v1/keys`), put it in the config, and restart the client's MCP process.
- **Hosted.** There is no server key to rotate. Each caller sends its own key. The operator holds none. Setting `CLOSARI_API_KEY` in the hosted env file is a start-up error on purpose.
- Keys are anonymous. The API shows a key once and stores only its SHA-256 hash. A key that is unused for 90 days is deleted, and a deleted key gives `API_KEY_INVALID`.
- A new key has no stake link. If the old key was linked to an account for a higher rate tier, the account must sign and link the new key again (`POST /v1/keys/link`).
- There is no revoke endpoint in M5a. A key that leaks cannot be cancelled. The owner stops using it, makes a new one, and lets the old one expire after 90 days without use.

## 5. Rolling back a release

The deploy directory is the clone named in the unit's `WorkingDirectory=` (`<repo>`).

```
cd <repo>
git log --oneline -n 10            # pick the last good commit
git checkout <last good commit>
bun install --frozen-lockfile
sudo systemctl restart closari-mcp
```

Then check:

1. `curl -s http://127.0.0.1:18640/healthz` gives `{"ok":true}`.
2. `tools/list` through any MCP client lists the tools of that commit.
3. A read tool such as `closari_get_status` answers, and its `meta.apiVersion` is `"1"`. The server refuses any other API version.

The server is stateless and has no schema or database, so a rollback needs no migration. `infra/README.md` ("Shared host") describes updating with `git pull` and the deploy script. Two cautions:

- The MCP and keeper units share the repository directory, so a checkout also changes the keeper's code at its next restart. Restart the keeper only on purpose, or check out the commit knowing it applies to both.
- After a detached checkout, run `git checkout main` before a later `git pull`.

A code change alone never authorizes a deploy: install or redeploy only on the owner's go-ahead.

## 6. After an incident

- Record the time, the codes seen and what fixed it.
- Check that `/healthz`, `tools/list` and one read tool pass.
- If the API was the cause, check `closari_recovery_info` from a client. It reports whether the API answers, the mode in effect and why.
