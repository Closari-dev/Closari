# Closari M6: MCP server for agents, design

Date: 2026-12-20. Status: written for the M6 plan with controller defaults. The user asked for the project to be
built without check-in questions, so every call below is recorded as a controller default. Builds on the M5a design
(`2026-12-20-closari-m5a-indexer-api-design.md`), which is M6's contract: M6 consumes only the public API of its §8,
plus the browser-safe parts of `@closari/core`.

Sources: Backend §4.6 (MCP server), §4.5 (API), §3.10 (gasless entry), §11 (M6 row); Overview §9 (agents, API and
MCP), §10 (who can use it) and §14 (copy rules); M5a spec §8 and §9; the M4 finding that trade builders need a gas
margin of at least 20%.

## 1. Goal and scope

`@closari/mcp` (`apps/mcp`) is a Model Context Protocol server that lets an agent read Closari markets, get quotes,
build trades and claims, and relay a signed trade. Every tool is a thin wrapper over the M5a public API (`/v1`).

- The server **never holds a user key**. A trade tool gives typed data. The agent signs it with its own wallet
  and then calls the relay tool with the signature, or it sends the direct transaction itself.
- **Two transports.** stdio, for an agent that runs the server locally; and Streamable HTTP, for a hosted
  endpoint.
- **The API enforces the geofence and the rate limits.** The MCP server reports `GEO_BLOCKED` plainly. It forwards
  the caller's identity so that both controls still apply to the person behind a hosted endpoint (D9, D10).
- **No contract, interface, API or indexer changes.** M6 adds a new workspace, its tests, a copy check, run files
  and documentation.

## 2. Decisions taken

> Superseded by the Chainlink settlement design (`2026-12-21-closari-chainlink-settlement-design.md`): D13 (the verifier levels, §11.5).
>
> Amended by the same design: D32. In `api` mode with the chain configured, `closari_get_settlement` also reads the day's Chainlink feed, to check the record against it (§11.5). It waits at most 5 seconds; a feed that cannot be read never fails the API path.

Every row is a controller default.

| # | Topic | Decision | Reconciles | Basis |
|---|---|---|---|---|
| D1 | SDK | The official MCP TypeScript SDK v2, the stable line: `@modelcontextprotocol/server` 2.6.0, with `@modelcontextprotocol/client` 2.6.0 for tests only. Both are pinned exactly and recorded in `DEPENDENCIES.lock`. v1 (`@modelcontextprotocol/sdk` 1.x) is not used: it pulls in Express and a much larger dependency tree | Backend §4.6 "official SDK" | controller default |
| D2 | Schemas | zod 4.6.7, the same pin as M5a. Tool inputs are `z.object` schemas; the SDK publishes them as JSON Schema | none | controller default |
| D3 | API access | REST `/v1` only, through a typed client (§5). There is no tRPC client and no import from `@closari/api`, so M6 does not depend on server code and builds before M5a's API lands. The response types are a local mirror of M5a §8; the integration test checks them against the real API | M5a §9 "M6 consumes only the §8 API" | controller default |
| D4 | Tool set | The nine tools of Backend §4.6 and M5a §9, with those names, plus eight read and key tools that the API already serves: history, account, pool, builder, status, stats, geo, and API key creation (§4). 17 tools | Backend §4.6 "nine tools" vs the M6 brief's read scope | controller default |
| D5 | Units in tool inputs | `shares`, `maxTotal` and `minNet` are decimal strings in whole units (`"100"`, `"2.5"`, `"62.80"`), at most 6 decimals, converted to base units before the API call. Outputs keep the API's base-unit strings, plus a `display` block (§6). One unit everywhere an agent types a number, so 100 shares is never sent as 100 base units | M5a D30 (base units on the wire) | controller default |
| D6 | Tool copy | Every tool description ends with one shared rule text that gives the halt time, the meaning of "close" and the void rule (§7). A test asserts that each description holds it. Descriptions, input field descriptions and every MCP-side message pass the full Overview §14 list through `scripts/checks/check-mcp-copy.ts` (in `bun run checks`) | Backend §11 M6 "every tool description includes the halt and void wording"; Overview §14 | controller default |
| D7 | Errors | API errors become tool results with `isError: true`: the code, the API's fixed message and its `details`. `GEO_BLOCKED` adds one plain sentence on what stays open (§8). MCP-side failures use their own codes (`API_UNREACHABLE`, `API_TIMEOUT`, `API_BAD_RESPONSE`, `BAD_INPUT`). No upstream error text, URL or stack ever reaches a tool result or a log line | M5a §8.7 | controller default |
| D8 | Gas margin | The API sets the gas limit at estimate × (1 + `GAS_MARGIN_BPS`), with a floor of 20% (M5a D34). The MCP passes `direct.gas` through unchanged and never lowers it. The integration test asserts that `direct.gas` is at least `eth_estimateGas × 1.2` at the quote block | M4 finding (estimates about 9% low) | controller default |
| D9 | Caller identity (HTTP) | The hosted server reads the client IP and the country, region and ASN headers only from peers in `MCP_TRUSTED_PROXY_CIDRS` (default loopback), the M5a D42 rule. Only `X-Real-IP` is read (never `X-Forwarded-For`), and only when it parses as an IP address, otherwise the peer address is used; a request with no peer address is refused with 400. It forwards them to the API as `X-Real-IP` and the configured geo headers. From an untrusted peer it forwards the peer address and no geo header. The API must list the MCP host in its `TRUSTED_PROXY_CIDRS` (loopback on the shared host), or every hosted caller would count as the MCP host | M5a D41, D42 | controller default |
| D10 | Caller identity (stdio) | stdio sends no forwarding or geo header. The API then sees the user's own connection through its public proxy, as it would for any direct client | none | controller default |
| D11 | API key | stdio: `CLOSARI_API_KEY` from the MCP client's config, sent as `Authorization: Bearer cls_…`. HTTP: the caller's own `Authorization: Bearer cls_…` header is passed through per request, and no server-wide key exists, so hosted callers never share one bucket. A key that fails the `cls_` format is refused at start-up (stdio) or not forwarded (HTTP) | M5a §8.6 | controller default |
| D12 | Builder code | Optional `CLOSARI_BUILDER` (an address) is the default `builder` of trade builds; a tool input overrides it. The builder rebate comes out of the protocol fee split, so it never changes what the trader pays | Overview §9 builder codes | controller default |
| D13 | Settlement verification | `closari_get_settlement` re-runs `@closari/core`'s offline `verifyBundle` on the served bundle, unless `verify` is false. It reports the local level, `ok`, the recompute result and whether they match the server's `verification` | M5a D4, D24 | controller default |
| D14 | Claims | `closari_build_claim` takes `account` and an optional `markets` filter. It gives the API's `claim(account)` call per market. Backend §4.6's `claimMany` calldata does not exist in the API; one call per market is what `claims.build` gives | Backend §4.6 vs M5a §8.2 | controller default |
| D15 | Relay input | `closari_relay_signed_trade` takes `{intentId, signature}` only (M5a D37). The stateless full-intent form of the API is not exposed | M5a §9 | controller default |
| D16 | Response checks | The envelope of every response is checked. The responses the server acts on or reshapes (quote, build, relay, positions, claims, market, settlement bundle) are parsed with zod. A response that fails parsing gives `API_BAD_RESPONSE` and is never forwarded to the agent half-read | none | controller default |
| D17 | HTTP serving | `createMcpHandler` from the SDK (web-standard `Request` → `Response`) on `Bun.serve`, stateless (one server instance per request), at `POST /mcp`, with 2025-era clients served by the SDK's stateless legacy path. `GET /healthz` reports liveness. The SDK's Host and Origin validation is on and refuses with 403; the Host header is always checked, the Origin header only when the request carries one. Allowed hosts and origins come from config, with loopback names by default (DNS-rebinding protection). Request bodies are capped at 256 KiB | Backend §4.6 "streamable HTTP" | controller default |
| D18 | Ports | `MCP_HOST` 127.0.0.1, `MCP_PORT` 18640 in production config. Tests on this PC use 18800–18849 only | M5a D29 (API 18620, Postgres 18632) | controller default |
| D19 | Timeouts and retries | 15 s per API call (`CLOSARI_API_TIMEOUT_MS`). One retry for reads on a network error or a 502/503. Never a retry for build, relay, claim or key creation: a relay retried after a lost response could be a duplicate (the API also refuses with `RELAY_DUPLICATE`) | none | controller default |
| D20 | Rate limiting in the MCP | None of its own. The API limits per forwarded IP and per key (D9, D11). A shared store and MCP-side limits are M8 items with the API's | M5a D5, D43 | controller default |
| D21 | Logging | JSON lines to stderr through `@closari/service`'s logger: tool name, duration and result code. No tool arguments, signatures, keys or URLs. stdout is reserved for the stdio protocol | M4 logging rule | controller default |
| D22 | Packaging | `@closari/mcp` stays a private workspace with a `bin` entry. Publishing it to npm is a team item (§11) | Backend §4.6 "stdio (npm package)" | controller default |
| D23 | Ops | New run files only: a systemd unit, an env example and an nginx location, documented in `infra/README.md`. The Compose service and the devnet install wait until M5a's API is installed there (§10) | M5a §10.3 | controller default |
| D24 | Integration test | It runs on the M5a anvil stack (`apps/api/test/stack.ts`): list → get → quote → build → sign locally → relay → positions → claim build, then settlement and status reads. It runs over both transports with the official client. Until M5a's API is on the branch, it skips with a message that names the missing module. Backend §11's "on the fork" is met on the local devnet, as the M5a end-to-end test does | Backend §11 M6 row | controller default |
| D25 | Recovery procedure | Recovery is covered on both sides. Operators: the runbook `infra/runbook-mcp.md` (crash or hang, dropped transports, upstream API or RPC trouble, API key rotation, rollback). Agents: two tools (D26, D29) plus documented flows in §8a and `apps/mcp/README.md` "Recovery" | Parent request after the M6 build ("the recovery procedure for MCP") | controller default |
| D26 | Intent status | `closari_get_intent_status(intentId)` reads `GET /v1/intents/:intentId`, an additive `/v1` read proposed to M5a, and maps the reply to `BUILT`, `SUPERSEDED`, `EXPIRED`, `SENT`, `MINED`, `REVERTED` or `DROPPED`, each with a fixed next step (§8a). `RELAYED` and `SENT` are one state: M5a writes a relay row only after broadcast. Until the endpoint exists, or after the intent is purged, `NOT_FOUND` is reported as `UNKNOWN`: never built here, or purged after its deadline | M5a §8.2 has no per-intent read; the MCP has no chain access in API mode for intents (D3) | controller default |
| D27 | Idempotent resend | Resending the same `intentId` and signature is safe: on chain the intent hash is the EIP-3009 nonce or the Permit2 witness nonce, so it executes at most once. When the relay answers `RELAY_DUPLICATE`, `closari_relay_signed_trade` reads the intent status and gives it as a successful result with `duplicate: true` and `executed` (true only for `SENT`, `MINED` or `SUPERSEDED`), not as an error. A relay row is written only after broadcast (D26), so right after `RELAY_DUPLICATE` a relay still in flight reads as `BUILT`: on this path `BUILT` gets its own step, "A relay of this intent may be in progress; check closari_get_intent_status again shortly; do not send a direct trade." A direct `buy()` is not covered by the intent nonce, so it could execute alongside the relay. After `API_UNREACHABLE` or `API_TIMEOUT` on a relay, the hint says to check the status before resending. The client still never retries a relay by itself (D19) | Backend §3.10 | controller default |
| D28 | Relay refusals | M5a Task 10 adds `RELAY_OWNER_CONTRACT` (422: the owner has code, either a contract or an EIP-7702 wallet), `RELAY_GAS_LIMIT` (422: the estimate is above the relay gas ceiling) and `RELAY_FEE_CAP` (503: the network fee is above the relayer's cap; retry later). These, plus `RELAY_DISABLED`, `RELAY_ACCOUNT_CAP` and `RELAY_GLOBAL_CAP`, give one fallback: build again with mode `direct` and send its `approve` (when present) and `direct` from the owner. The client lists the whole M5a code catalogue as `API_CODES`. `/v1/status` `relay.caps.maxGasPerTrade` is typed and shown | M5a Task 10 (parent session) | controller default |
| D29 | LP payout recovery | `closari_build_lp_claim(receiver)` reads `owedWithdrawal` from `GET /v1/accounts/:receiver` and, when it is above zero, gives the `claimWithdrawal(receiver)` call from `POST /v1/pool/build` (`kind: "claimWithdrawal"`). Anyone may send it, and the payout goes to the receiver. It is never geofenced: exits stay open. Deferred market payouts need no new tool, because `closari_build_claim` already includes deferred claims (M5a `claims.build`) | Overrides §14's "withdrawal builds stay on the site" for this one exit | controller default |
| D30 | Tool count | 22 tools: the 17 of D4, plus `closari_get_intent_status` and `closari_build_lp_claim` (D26, D29), plus `closari_build_lp_withdraw`, `closari_build_unstake` and `closari_recovery_info` (D34) | D4 | controller default |
| D31 | Recovery principle | Closari holds no recovery power. A user reaches their funds without any Closari service: with an RPC URL, the factory address and their own wallet. The MCP server's recovery mode reads state from the contracts and gives **unsigned** transactions for every permissionless exit. It signs nothing, holds no key, and has no exit the user could not make with any wallet | Parent request ("the operator holds no recovery power; users can always reach their funds without the operator's services") | controller default |
| D32 | Recovery mode config | `CLOSARI_MODE` = `auto` (default), `api` or `recovery`; `CLOSARI_RPC_URL` (http or https; never logged, as it can hold a provider key); `CLOSARI_FACTORY` (address); `CLOSARI_START_BLOCK` (default 0; the factory's deployment block makes scans faster). `auto`: the API is tried before the chain, and the chain is used when the API is unreachable or times out and the chain is configured (the client's one read retry covers a network error or a 502 or 503, never a timeout). `recovery`: the API is never called, and the RPC URL and factory are required. `api`: the chain is never used, except by the chain-only tools (`closari_build_unstake`, `closari_recovery_info`), which need no API and report mode `recovery`. When the API is unreachable, times out or answers 502, 503 or 504 through a gateway, `auto` falls back and then skips the API for 60 seconds. The skip is shared by every caller of the process, so a buy ignores it: `closari_build_trade` with `side: "buy"` always tries the API and is refused with `RECOVERY_EXITS_ONLY` only when its own API attempt finds the API down. Sells and the other exits keep the skip. A hosted endpoint normally leaves `CLOSARI_RPC_URL` and `CLOSARI_FACTORY` unset: recovery mode is meant to run locally for the user, and on a hosted endpoint the RPC quota would be shared by all callers. stdio also takes `--recovery`, which sets the mode. Root script: `bun run mcp:recovery`. In `api` mode with the chain configured, `closari_build_lp_withdraw` reads the pool's `decimals()` on chain to convert the LP share amount, then falls back to the API's pool response and then to the fixed 6; a chain read that fails never fails the API path | none | controller default |
| D33 | Chain reader | The reader works from the factory alone. `discoverAll(factory)` (`@closari/service`) gives the pool, oracle, staking and USDG. The market set comes from the factory's `DayListed` logs, read with the adaptive pager from `CLOSARI_START_BLOCK`. It is cached in the process and extended on each use. An account's markets come from `Trade` logs filtered by the indexed `owner` topic, and are kept only when the log's address is in the market set (spoofed logs are dropped, M5a D10). State is read live at one pinned head block: `shares(account, i)`, `state()`, `claimable(account)`, `config()`, the pool's `balanceOf`, `owedWithdrawal` and `navInstant`, and staking's `matureOf` and `pendingOf`. RPC errors give the fixed code `CHAIN_UNAVAILABLE` and never their text. Scans run one at a time and reads at most 8 at once; a caller waits at most 30 seconds (a reader option) for the scan lock or for a read slot, then fails with `CHAIN_UNAVAILABLE`, and the queue behind it keeps its order | M5a D9, D10 | controller default |
| D34 | Recovery tools | In recovery mode, these tools run from the chain: `closari_get_positions` (shares are never cleared by a claim, so a settled market with `claimable` 0 is labelled "nothing to claim (claimed or lost)" in `display`, and the summary counts only settled holdings with something to claim); `closari_build_claim` (one `claim(account)` per market with `claimable > 0`); `closari_build_lp_claim` (`claimWithdrawal(receiver)` when `owedWithdrawal > 0`); `closari_build_trade` for **sells only** (`quoteSell` at the head, `minNet` from `slippageBps`, the deadline capped at `haltTs − 1`, gas = estimate × 1.25 with a fallback of 500,000 × 1.25). New tools: `closari_build_lp_withdraw` (`withdrawInstant` or `requestWithdraw`; the API's `pool.build` in API mode, local encoding in recovery mode), `closari_build_unstake` (`unstake(amount)`, always local, needs the chain config) and `closari_recovery_info` (the mode in effect and why, the discovered contracts, the scanned range, and the permissionless safety nets, §8b). Buys are refused in recovery mode (`RECOVERY_EXITS_ONLY`), so recovery never opens new exposure outside the API's geofence. Every other tool in recovery mode gives `RECOVERY_UNSUPPORTED` with the list of exit tools. `claimMany(accounts)` (one market, many accounts) is listed in `closari_recovery_info` and the funds document, not built | D31 | controller default |
| D35 | Mode reporting | Every tool result, error results included, carries `mode: "api" \| "recovery"` in `structuredContent`. A recovery-mode summary starts with "[recovery mode]" and, under `auto`, says why ("the Closari API could not be reached"). One exception: an input that fails the tool's schema is refused by the SDK before the handler runs (P1), and that "Input validation error" result has no `mode` | Parent request | controller default |
| D36 | Funds document | `docs/keep-access-to-your-funds.md` (public, copy rules apply). It covers: Closari holds no recovery power and cannot restore lost wallet keys; what the guardian and timelock can and cannot do; every exit function by contract, with who may call it and when; the permissionless settlement safety nets; and how to run the MCP locally in recovery mode against any RPC, or to call the functions from any wallet without it. The M5b site's `/if-closari-stops` page links to it | Parent request | controller default |
| D37 | Recovery tests | Unit tests run with the API mocked as unreachable and a fake chain port. The anvil integration test (`apps/mcp/test/e2e/recovery.e2e.test.ts`) uses the keeper's harness (`@closari/keeper/anvil`) and no API: list a day, the user buys directly, the keeper settles, then through recovery mode the user claims, sells on a trading market, and withdraws LP shares, all sent with the user's own key. It needs Foundry's `anvil` and skips with a clear message without it. It does not wait for M5a | Parent request | controller default |
| D38 | Intent status (M5a final contract) | M5a adds `relay.status = "superseded"` (a third party executed the same intent) and `executed` = "the nonce is used" (by a trade or a cancellation). Both map to `SUPERSEDED`: do not send it again, and check positions. The signing-mode change is `MODE_CHANGED`. Only a `dropped` row (never broadcast) can be sent again; a `reverted` row still blocks a resend, so after `REVERTED` the next step is a new intent (new id and nonce), never the old one. `deadline` is null once the stored intent is purged (an hour after its deadline) and only the relay row remains: then the relay row decides, and with no relay row the status is `EXPIRED` | M5a Task 10 fix round 2 and commit 5ec2115 | controller default |

## 2a. Planning adjustments

Readings of this spec where it was silent, or where the SDK did not match it, made while planning and building.

| # | Topic | Adjustment | Basis |
|---|---|---|---|
| P1 | Schema errors | `McpServer` validates tool input against the zod schema before the handler runs. An invalid input gives an `isError` result whose text starts "Input validation error"; that is the refusal "before any API call" in §12. `BAD_INPUT` covers what a schema cannot express: zero amounts, `maxTotal` on a sell, `minNet` on a buy | planning |
| P2 | Caller identity on HTTP | `createMcpHandler` hands the factory a copy of the request, so a `WeakMap` keyed by the request cannot carry the peer address. `createHttpApp` deletes any incoming `x-closari-mcp-caller` header and sets its own: base64url JSON of `{ ip, country, region, asn, apiKey }`, which the factory reads from `ctx.requestInfo` | planning |
| P3 | Era | The SDK serves both 2026-07-28 ("modern") and 2025 ("legacy") clients. The 2.6.0 client still opens with the 2025 handshake by default. Both paths call the same factory | planning |
| P4 | Bun idle timeout | `Bun.serve` closes idle connections after 10 s by default, shorter than the SDK's 15 s SSE keep-alive. The HTTP entry sets `idleTimeout: 120` | planning |
| P5 | Tool page size | `closari_list_markets` caps `limit` at 100 (default 20), below the API's 500, to keep agent context small. `nextCursor` pages through the rest | planning |
| P6 | Integration test interface | M5a's `apps/api/test/stack.ts` is not on this branch. The test is written against its planned interface, `startStack(port, env?)` giving `{ c, app, markets, stop() }`, and skips while the file is missing. After the M5a merge the parent session runs it and fixes any drift | planning |

## 3. Package

| Path | Contents |
|---|---|
| `apps/mcp/package.json` | `@closari/mcp`, private; `bin: { "closari-mcp": "src/stdio.ts" }`; scripts `typecheck`, `stdio`, `http`; dependencies `@closari/core`, `@closari/service`, `@modelcontextprotocol/server`, `viem`, `zod`; devDependency `@modelcontextprotocol/client` |
| `src/config.ts` | `loadMcpConfig(env, transport)`: every §9 variable, validated |
| `src/units.ts` | Decimal string ↔ base units (6 decimals), WAD → implied chance, USDG display |
| `src/api/types.ts` | The mirrored M5a response types and their zod schemas (D16) |
| `src/api/client.ts` | `ApiClient`: one method per endpoint, envelope parsing, typed errors, timeouts and retries (D19), forwarding headers (D9–D11) |
| `src/copy.ts` | Every fixed string: the shared rule text, tool descriptions, field descriptions, MCP-side error messages, next-step texts |
| `src/errors.ts` | `ToolFailure`, `toToolError(e)`: API and MCP-side errors as tool results (D7) |
| `src/tools/*.ts` | One file per tool group: `markets.ts`, `trade.ts`, `account.ts`, `settlement.ts`, `protocol.ts` (pool, status, stats, geo, keys) |
| `src/server.ts` | `createServer(deps)`: an `McpServer` with all 22 tools registered; `deps` = `{ api, cfg, log }` |
| `src/stdio.ts` | stdio entry |
| `src/http.ts` | `createHttpApp(cfg)`: `fetch` handler with `/mcp` and `/healthz`, caller identity (D9) |
| `src/main-http.ts` | HTTP entry (`Bun.serve`) |

## 4. Tools

Names follow `closari_<verb>_<object>`. "Annotations" are the MCP tool annotations: `ro` = `readOnlyHint: true`;
every tool sets `openWorldHint: true` (it reads a live chain).

| Tool | Input | API | Output (structured) | Annotations |
|---|---|---|---|---|
| `closari_get_calendar` | `from`, `to` (dates or dayIds, at most 400 days apart) | `GET /v1/calendar` | Days: on-chain session, reference session, skips, listing state | ro |
| `closari_list_markets` | `date?`, `ticker?`, `kind?`, `state?`, `limit?` (1–100, default 20), `cursor?` | `GET /v1/markets` | Markets with edges, last prices, volume, state, `haltTs`, the rule; `display.impliedChance` per outcome; `nextCursor` | ro |
| `closari_get_market` | `address` | `GET /v1/markets/:address` | Full config, live prices at the head, final info, the rule; `display` | ro |
| `closari_quote` | `address`, `outcome`, `shares`, `side` (default `buy`), `account?` | `GET /v1/markets/:address/quote` | The contract's quote at a pinned block (gross, fee, total, average price, prices before and after); `display` | ro |
| `closari_get_history` | `address`, `interval` (default `1h`), `from?`, `to?` | `GET /v1/markets/:address/history` | Price series, at most 2,000 points | ro |
| `closari_build_trade` | `address`, `owner`, `outcome`, `shares`, `side` (default `buy`), `maxTotal?` or `minNet?`, `slippageBps?`, `deadline?`, `builder?`, `mode?` (default `auto`) | `POST /v1/trades/build` | `intentId`, `mode`, `intent`, `typedData` (sign as EIP-712), `direct` transaction, `approve` transaction or null, the quote, `display`, `nextSteps` | — |
| `closari_relay_signed_trade` | `intentId`, `signature` | `POST /v1/trades/relay` | `relayId`, `txHash`, `nextSteps` | `destructiveHint: true` |
| `closari_get_positions` | `account` | `GET /v1/positions/:account` | Positions, live claimable amounts, deferred claims; `display` | ro |
| `closari_get_account` | `account` | `GET /v1/accounts/:account` | Positions, claimable, P&L, staking, LP balance, queued withdrawals, relays used today | ro |
| `closari_build_claim` | `account`, `markets?` | `POST /v1/claims/build` | One `claim(account)` transaction per market with something claimable; total; `nextSteps` | — |
| `closari_get_settlement` | `ticker`, `date`, `verify?` (default true) | `GET /v1/settlements/:ticker/:date` | The proof bundle, the server's verification, and the local re-verification (D13) | ro |
| `closari_get_builder` | `address` | `GET /v1/builders/:address` | Builder accruals, claimable markets, `claimBuilder` calldata | ro |
| `closari_get_pool` | none | `GET /v1/pool` | Free cash, reserved, both NAVs, limits, queue, NAV-per-share changes over stated windows; M8c: the pool return, the most a day can cost, the opening progress, and the timelock delay in force in the summary | ro |
| `closari_get_status` | none | `GET /v1/status` | Indexer progress, alerts, recent settlements, USDG mode, relay state, geofence mode | ro |
| `closari_get_stats` | none | `GET /v1/stats` | Launch metrics against their thresholds | ro |
| `closari_check_access` | none | `GET /v1/geo` | Whether new positions are refused for the caller, the mode, the scope and what stays open | ro |
| `closari_create_api_key` | none | `POST /v1/keys` | A new anonymous key, shown once, and how to configure it (§9) | — |
| `closari_get_intent_status` | `intentId` | `GET /v1/intents/:intentId` (D26) | `status` (§8a), the relay row when there is one, `nextSteps` | ro |
| `closari_build_lp_claim` | `receiver` | `GET /v1/accounts/:receiver`, then `POST /v1/pool/build` | `owedWithdrawal`, the `claimWithdrawal(receiver)` call or nothing to claim, `nextSteps` | — |

Input rules (zod):

- Addresses: `0x` + 40 hex characters, any casing.
- Dates: `YYYY-MM-DD` or a dayId.
- `outcome`: an integer 0–7, never a name. The convention follows `SettlementOracle._settle` and core's `marketOutcome`. ABOVE: 1 means the settlement price is strictly above the strike, 0 means not above (a tie within the confidence band voids the market). UPDOWN: 1 is up (above the recorded open), 0 is down. RANGE: buckets ascend from index 0, and the index is the number of edges below the price. Chain-built outputs show a display label per held outcome from the market's kind: ABOVE "yes, above the strike" or "no", UPDOWN "up" or "down", RANGE "bucket N".
- Amounts: D5.
- `slippageBps`: 0–500.
- `signature`: `0x` + 130 hex characters (65 bytes, r, s, v).
- `intentId`: 32 bytes of hex.

The API remains the authority, and its `BAD_REQUEST` details are passed through.

## 5. API client

- `ApiClient({ baseUrl, timeoutMs, apiKey?, forward? })`, with one method per row of §4.
- **Requests.** `GET` with a query string, or `POST` with a JSON body. Amounts are already base-unit strings. The
  path segments `:address`, `:ticker` and `:date` are URI-encoded.
- **Headers.**
  - `Accept: application/json`.
  - `Authorization: Bearer <key>` when a key is set (D11).
  - With `forward`: `X-Real-IP`, plus the country, region and ASN headers under the API's names (config, default
    `X-Closari-Country`, `X-Closari-Region`, `X-Closari-Asn`) (D9).
- **Responses.**
  - Success: `{ data, meta }` (plus `nextCursor` on pages). `meta.apiVersion` must be `"1"`; any other value gives
    `API_BAD_RESPONSE` (M5a D47).
  - Errors: `{ error: { code, message, details? } }` with the HTTP status. A body that is not JSON gives
    `API_BAD_RESPONSE` with the status only.
  - `Retry-After` is kept for `RATE_LIMITED`.
- **Retries** per D19: reads only, at most one, 250 ms after the failure.
- **Timeouts.** `AbortSignal.timeout(timeoutMs)`; a timeout gives `API_TIMEOUT`.

## 6. Results

Each tool result has:

- `structuredContent`: `{ data, meta, display? }`. `data` is the API's data (after the D16 parse), `meta` is the
  API's meta (`chainId`, `indexedBlock`, `headBlock`), and `display` holds the readable values.
- One `text` content block. It opens with a short plain summary, for example "Quote at block 1234: buying 100
  shares of outcome 1 costs 62.72 USDG including a 0.31 USDG fee", followed by the same JSON. Clients that read
  only text get everything.

`display` values are labelled display only and never used for anything else:

- USDG amounts with 2 decimals (6 when below 0.01).
- Shares with up to 6 decimals.
- WAD prices as an implied chance with 4 decimals (`0.6241`).
- Times as ISO UTC.

Base-unit strings stay authoritative.

`nextSteps` (build, relay and claim) are fixed texts from `copy.ts`. They say what to sign or send and in which
order. Examples:

- "Sign `typedData` with the owner's wallet (EIP-712), then call `closari_relay_signed_trade` with `intentId` and
  the signature."
- "Or send `approve` (when present) and then `direct` from the owner."

The texts never suggest a price or a position.

## 7. Shared rule text

> Superseded by the Chainlink settlement design (`2026-12-21-closari-chainlink-settlement-design.md`): the rule text is §11.9's.

Every tool description ends with:

> Close means Closari's settlement price: Pyth's price in the session's close second, in stock-token terms,
> cross-checked against Chainlink; it is not an exchange print. Trading halts at each market's haltTs, 10 minutes
> before the session close (15:50 ET on a full day). If no valid price arrives in time or the price is within its
> confidence band of an edge or of the open, the market is voided and every position is paid at the market's void
> prices (its 60-minute average before the halt), not at cost. The guardian, which belongs to the same team that funds the pool, can also void a market before its trading ends. That is meant for an unscheduled exchange closure, but the contract does not check the reason. The void prices are then the average over the market's whole trading life.

- **Checks.** A unit test asserts the text on all 22 tools. `check-mcp-copy.ts` scans `apps/mcp/src/copy.ts`, every
  `.describe(...)` text in `apps/mcp/src`, the registered descriptions, every string literal and template-literal text
  in `apps/mcp/src/tools/*.ts` and `apps/mcp/src/mode.ts`, and, as prose with a plain word-and-phrase scan,
  `docs/keep-access-to-your-funds.md`, `infra/runbook-mcp.md` and `apps/mcp/README.md`, against the full Overview §14
  list.
- **The list.** That is the code-wide banned words, plus: returns, regulated, licensed, CFTC, partner, endorse,
  first, "available in the US", "closing auction", "share of fees" and "revenue share".
- **Shared code.** The word list is shared with M5a's `check-api-copy.ts` after the merge (§11). Until then it is
  local to the MCP check.

## 8. Errors in tool results

| Source | Result text |
|---|---|
| Any API error | `<CODE>: <API message>`, plus `details` as JSON when present |
| `GEO_BLOCKED` | Adds: "This applies to buys, relays and pool deposits from the caller's jurisdiction. Reading, selling, claiming and LP withdrawals stay open. The contracts cannot be geofenced; this is a policy of this API." |
| `RATE_LIMITED` | Adds the `Retry-After` seconds, and that a free API key in `CLOSARI_API_KEY` raises the limit |
| `RELAY_DISABLED`, `RELAY_ACCOUNT_CAP`, `RELAY_GLOBAL_CAP`, `RELAY_OWNER_CONTRACT`, `RELAY_GAS_LIMIT` | Adds: build again with mode `direct` and send its `approve` (when present) and `direct` from the owner (D28) |
| `RELAY_FEE_CAP` | Adds: retry later, or build again with mode `direct` and send it from the owner |
| `RELAY_DUPLICATE` | Not an error from `closari_relay_signed_trade`: the intent status is given instead (D27) |
| `API_UNREACHABLE` / `API_TIMEOUT` after a relay | Adds: check `closari_get_intent_status` before resending; a signed intent executes at most once. The relay may still land, so resend the same intent and signature if needed, never a direct trade for the same purpose |
| `USDG_MODE_CHANGED`, `INTENT_EXPIRED` | Adds: "Build the trade again." |
| `API_UNREACHABLE` / `API_TIMEOUT` | "The Closari API could not be reached." / "The Closari API did not answer in time." |
| `API_BAD_RESPONSE` | "The Closari API sent a response this server does not understand." |
| `BAD_INPUT` | Field and issue from the local schema or the unit conversion |

Tool results never contain an upstream error message, a stack, the API URL or a header value.

## 8a. Recovery for agents (D25–D29)

`closari_get_intent_status` maps the `GET /v1/intents/:intentId` reply. The rules are checked in this order, and the earliest one that matches decides.

| Status | When | Next step |
|---|---|---|
| `MINED` | The relay row is `mined` | Nothing to do; `closari_get_positions` shows the shares |
| `SENT` | The relay row is `sent` (broadcast, no receipt yet) | Wait and check again; do not build a new trade for the same purpose yet |
| `REVERTED` | The relay row is `reverted` | Nothing was traded and the owner paid no gas. Never send this intent again. Check the market (`closari_get_market`) and build a new trade (new intent) if it still trades |
| `SUPERSEDED` | The relay row is `superseded`, or `executed` is true (the nonce was used by another sender or a cancellation) | Do not send it again; check `closari_get_positions` for the owner (D38) |
| `NOT_KNOWN_YET` (added 2026-12-28; decides before `REVERTED`) | `executed` is null for an order by signature that was given to the relay, whose deadline has passed or whose signing mode changed | Do not build a new trade for the same purpose yet; ask again in some seconds |
| `DROPPED` | The relay row is `dropped` (never broadcast) | Send the same `intentId` and signature again, or build again with mode `direct` |
| `MODE_CHANGED` | `modeCurrent` is false | Build the trade again; the signing mode changed |
| `EXPIRED` | The deadline has passed, or the stored intent is purged (`deadline` null) with no relay row | Build the trade again; the old signature can never execute |
| `BUILT` | Anything else | Sign and relay it. If it may already have been sent to the relay, send the same intent and signature again (it executes at most once), never a direct trade. Right after `RELAY_DUPLICATE`, `BUILT` can be a relay still in flight (a relay row is written only after broadcast, D26): that path says to check the status again shortly and not to send a direct trade |
| `UNKNOWN` | The API answers `NOT_FOUND` | Never built here, or purged after its deadline. Check `closari_get_positions`; build again if needed |

Flows, which are also in `apps/mcp/README.md` "Recovery":

1. **Interrupted after signing.** Check `closari_get_intent_status`. Resend the same `intentId` and signature only when the status is `BUILT` or `DROPPED`. A resend never executes twice (D27). Once an intent may have reached the relay, never send a direct trade for the same purpose: a direct `buy()` is not covered by the intent nonce, so the owner could end up with two positions.
2. **Relay refused.** For every `RELAY_*` refusal, build again with mode `direct` and send `approve` (when present) and then `direct` from the owner. For `RELAY_FEE_CAP`, retrying later is also fine (D28).
3. **Trade reverted or deadline passed.** Nothing executed. Re-read the market, quote again and build a new trade. Never reuse an expired intent.
4. **Market payouts.** `closari_build_claim(account)` gives one `claim(account)` per market with something claimable, deferred claims included. Anyone may send them.
5. **LP payouts.** `closari_build_lp_claim(receiver)` gives `claimWithdrawal(receiver)` when `owedWithdrawal` is above zero (D29).

## 8b. Recovery mode and the chain-side safety nets (D31–D37)

In recovery mode the server needs only `CLOSARI_RPC_URL`, `CLOSARI_FACTORY` and the user's address. It gives unsigned transactions for these exits. All of them are permissionless, and none needs a Closari service:

| Contract | Function | Who may call | When |
|---|---|---|---|
| Market | `claim(account)` | Anyone; the payout goes to `account` | After the market resolved or voided, while `claimable(account) > 0` (deferred claims included) |
| Market | `claimMany(accounts)` | Anyone | The same, for several accounts in one market |
| Market | `sell(outcome, shares, minNet, deadline, builder)` | The share owner | While the market trades, before `haltTs` |
| House pool | `withdrawInstant(shares, receiver, minAssets)` | The LP share owner | When free cash allows |
| House pool | `requestWithdraw(shares, receiver)` | The LP share owner | Any time; served in queue order |
| House pool | `claimWithdrawal(receiver)` | Anyone; the payout goes to `receiver` | While `owedWithdrawal(receiver) > 0` |
| Staking | `unstake(amount)` | The staker | Any time, except while the CLSR token itself refuses transfers (a pause or a blocklist); pending stake is taken before mature stake |

Safety nets that need no operator, explained by `closari_recovery_info`. Anyone may call each of these once its condition holds:
- Settlement oracle: `recordOpen(token, dayId, tier, pythUpdate)` and `submitClose(token, dayId, tier, pythUpdate, clRoundId)` (each with a signed Pyth update from Pyth's public service and its update fee as value), `finalizeOpen`, `finalizeClose`, `voidNoOpen`, `voidExpired` (no close price within 2 hours of the close: the day is then final as a void, and `settleMarkets` voids its markets) and `settleMarkets(token, dayId, from, to)`.
- Market: `sweep()`.
- Fee router: `distribute(market)` (on a resolved market, before its `sweep`; the pool refuses the sweep of a resolved market with fees undistributed, `FeesFirst`).
- House pool: `processQueue(maxItems)`, which runs only while no traded market is live, so every traded market must be swept before it runs.

The order for a day with no keeper: settle the day, `distribute` each resolved market, `sweep` each market, then `processQueue`.

## 9. Configuration

| Variable | Transport | Meaning |
|---|---|---|
| `CLOSARI_API_URL` | both | API base URL, default `http://127.0.0.1:18620`; http or https only |
| `CLOSARI_API_KEY` | stdio | Optional `cls_…` key (D11). Refused at start-up if malformed |
| `CLOSARI_API_TIMEOUT_MS` | both | Default 15,000 |
| `CLOSARI_BUILDER` | both | Optional default builder address (D12) |
| `MCP_HOST`, `MCP_PORT` | HTTP | Default `127.0.0.1`, 18640 |
| `MCP_TRUSTED_PROXY_CIDRS` | HTTP | Default `127.0.0.1/32,::1/128` |
| `MCP_COUNTRY_HEADER`, `MCP_REGION_HEADER`, `MCP_ASN_HEADER` | HTTP | Incoming header names from the proxy. Defaults are the API's names |
| `API_COUNTRY_HEADER`, `API_REGION_HEADER`, `API_ASN_HEADER` | HTTP | Outgoing header names. Defaults are the API's names |
| `MCP_ALLOWED_HOSTS`, `MCP_ALLOWED_ORIGINS` | HTTP | Comma lists for Host and Origin validation. Default: loopback names only |
| `CLOSARI_MODE` | both | `auto` (default), `api` or `recovery` (D32). Anything else is a start-up error |
| `CLOSARI_RPC_URL` | both | An RPC for the chain, http or https. Never logged. Set together with `CLOSARI_FACTORY`; both are required in `recovery` mode |
| `CLOSARI_FACTORY` | both | The factory address, from which the pool, oracle, staking and USDG are found (D33) |
| `CLOSARI_START_BLOCK` | both | Where the `DayListed` scan starts. Default 0. The factory's deployment block makes scans much faster on a public RPC |
| `--recovery` | stdio | A command-line flag that sets the mode to `recovery`, over `CLOSARI_MODE`. Root script `bun run mcp:recovery` |

Example client config for stdio (placeholders only):

```json
{ "mcpServers": { "closari": { "command": "bun", "args": ["run", "<repo>/apps/mcp/src/stdio.ts"],
  "env": { "CLOSARI_API_URL": "https://<api-host>", "CLOSARI_API_KEY": "cls_<key>" } } } }
```

## 10. Ops

- **Unit.** `infra/shared-host/closari-mcp.service` follows the M5a units: `Restart=always`,
  `EnvironmentFile=` outside the repository, `ProtectSystem=strict` and `MemoryMax=256M`.
- **Env.** `infra/shared-host/mcp.env.example` holds placeholders only.
- **nginx.** `infra/shared-host/nginx-closari-mcp.conf` documents
  `location /mcp { proxy_pass http://127.0.0.1:18640/mcp; }`. The proxy sets `X-Real-IP` and overwrites the
  country header with its own value, as the API block does. Buffering is off for SSE, and there is a request size
  limit. `deploy.sh` does not install it.
- **Runbook.** `infra/README.md` gains "MCP server": start, configure, and check `/healthz`.
- **After M5a's API is installed on the devnet** (carry-forward, §11): a Compose `mcp` service and the devnet
  install. A code change never authorizes a deploy (AGENTS.md).

## 11. Risks, team items and carry-forward

- **Hosted geofence depends on the proxy chain.** With the MCP host outside the API's `TRUSTED_PROXY_CIDRS`, every
  hosted caller shares the MCP host's IP and country, and the geofence no longer sees the caller. The runbook
  states the requirement, and the integration test covers forwarding. It is a mitigation, not a defence: anyone can
  call the contracts directly (Overview §10).
- **M5a dependency:** `GET /v1/intents/:intentId` (D26; added in M5a Task 10). Until it is on the API, `closari_get_intent_status` reports `UNKNOWN`, and the duplicate-relay success path cannot read a status. Recovery mode does not use the API.
- **npm publication** of the stdio package: name, scope and the publishing account are team items.
- **Hosted endpoint domain:** a team item; the repository uses placeholders.
- **After the M5a merge:**
  - run the integration test, which skips until then;
  - share the copy word list with `check-api-copy.ts`;
  - add the Compose service;
  - install on the devnet, on the user's go-ahead.
- **API drift.** The client mirrors M5a §8 by hand (D3). The integration test is the guard. A breaking API change
  opens `/v2` (M5a D47), and the client pins `apiVersion` "1".

## 12. Tests (M6 acceptance)

| Area | Tests |
|---|---|
| Units | Decimal ↔ base units (6 decimals): rounding refused, negative and malformed refused, the largest values; WAD → implied chance; USDG display |
| Config | Defaults; a malformed key, URL, CIDR or port refused; the HTTP header names |
| API client (mocked `fetch`) | Paths, query strings, bodies and headers per endpoint; envelope and `apiVersion` check; every error code mapped; non-JSON body; timeout; one retry for reads only, none for build, relay, claim or keys; no URL or upstream text in any error |
| Tool schemas | All 22 tools listed with their input JSON Schema; each description ends with the rule text (§7); annotations as in §4; invalid inputs refused with `BAD_INPUT` before any API call |
| Tools (mocked API, typed fixtures) | Each tool against fixture responses typed with the mirrored types: the API call made, the result's structure and `display`; base-unit conversion of `shares`, `maxTotal` and `minNet`; the default builder and its override; the claim `markets` filter; `GEO_BLOCKED`, `RATE_LIMITED`, `RELAY_DISABLED` and `INTENT_EXPIRED` texts; `direct.gas` passed through unchanged |
| Signing | The build fixture's EIP-3009 and Permit2 typed data, signed with a test key through viem, recover to the owner. The JSON-safe typed data converts back to viem's types without loss |
| Settlement | A served bundle re-verified with `verifyBundle`: matches the server; a tampered bundle reported as a mismatch; `verify: false` skips the local check |
| Transports | The official client over stdio (the real entry, spawned) and over Streamable HTTP (`createHttpApp` on a test port): initialize, list tools, call a read tool against a stub API on a test port. HTTP: a foreign Origin (when sent) or Host is refused with 403; the body cap; `/healthz`; caller IP and geo headers forwarded only from a trusted peer; the caller's key forwarded and a malformed one dropped |
| Copy | `check-mcp-copy.ts` passes. A planted banned word in a description fails it (unit test of the checker) |
| Recovery (D25–D29, D38) | `closari_get_intent_status`: every status of §8a from fixtures, including `SUPERSEDED` (relay row or `executed`), a reverted row that still blocks a resend, a purged intent (`deadline` null) and `UNKNOWN` on `NOT_FOUND`. A duplicate relay (`RELAY_DUPLICATE`) gives the status as a success, not an error. The relay refusal codes carry the `direct` fallback hint, `RELAY_FEE_CAP` the retry hint, and `API_UNREACHABLE` or `API_TIMEOUT` after a relay the check-status hint. `closari_build_lp_claim`: nothing owed, owed, queued requests; never geofenced |
| Recovery mode (D31–D37) | Unit tests with the API mocked as unreachable and a fake chain port: mode selection (`auto`, `api`, `recovery`; the fallback on `API_UNREACHABLE`, `API_TIMEOUT` and a 502, 503 or 504 gateway answer; the 60-second skip; an API's own error never counts as down); `mode` and the "[recovery mode]" prefix on every result, errors included; `RECOVERY_UNSUPPORTED`, `RECOVERY_EXITS_ONLY` and `CHAIN_NOT_CONFIGURED`; the chain reader (market set from `DayListed`, owner-topic `Trade` logs with spoofed logs dropped, one pinned block, lagging heads, bounded reads and scans, no RPC text or URL in any error or log); positions, claims, LP claim, LP withdrawal (instant and queued), unstaking and sells from the chain; `closari_recovery_info`; the LP decimals read in API mode. The anvil end-to-end test `apps/mcp/test/e2e/recovery.e2e.test.ts` (D37), with no API: a day is listed, the user buys directly, the keeper settles with its trader claims off, and through recovery mode the user reads positions, sells on a trading market, claims, withdraws LP shares and unstakes, each sent with the user's own key; no request reaches the API URL. It needs `anvil` and initialised submodules, and skips with a message without `anvil` |
| Integration (D24) | On M5a's stack: list → get → quote → build (EIP-3009) → sign with the owner's test key → relay → wait for the receipt → positions show the shares → claim build; `direct.gas` ≥ `eth_estimateGas × 1.2`; settlement and status reads; `GEO_BLOCKED` surfaced for a blocked country header through the HTTP transport. Skips with a clear message until `apps/api/test/stack.ts` exists |

## 13. Root changes

- `package.json`:
  - `lint` adds `apps/mcp`;
  - `typecheck` adds `apps/mcp`;
  - `test:ts` adds `apps/mcp/test/unit`;
  - `checks` adds `check-mcp-copy.ts`;
  - new scripts `mcp:stdio`, `mcp:http` and `mcp:e2e`.
- `biome.json` includes `apps/mcp/**`.
- `scripts/checks/check-deps.ts` lists `apps/mcp` as a strict workspace.
- `DEPENDENCIES.lock` `ts` gains the two SDK packages and zod.
- The README roadmap row for M6 and the developer table are updated. `apps/mcp/README.md` holds the tool list and
  the client configuration.

## 14. Out of scope

- Hosting the endpoint and publishing the npm package: team items.
- MCP resources, prompts and subscriptions. The stream stays an API feature; agents poll the read tools.
- Pool deposit and withdrawal builds, stake links, and staking actions. They stay on the site (M5b) and the API. The exceptions are the recovery exits: the LP payout claim (D29), the LP withdrawal and unstaking (D34).
- Any signing or key storage in the server.
- Any change to contracts, interfaces, the API or the indexer.

## 15. Definition of done

1. `@closari/mcp` exists with both transports and the 22 tools (D30), the operator runbook and the agent recovery flows (D25).
2. The §12 tests pass. The integration test is written and skips until M5a's API is on the branch.
3. `bun run lint`, `bun run typecheck`, `bun run test:ts` and `bun run checks` pass.
4. The run files and runbook exist, with placeholders only.
5. The branch is pushed. The merge into `main` follows M5a, and the parent session does it.
