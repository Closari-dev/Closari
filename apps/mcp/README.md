# @closari/mcp

A Model Context Protocol server that lets an agent read Closari markets, get quotes, build trades and claims, and relay a signed trade. Most tools are thin wrappers over the public Closari API (`/v1`). The server never holds a key: a trade tool gives typed data or a transaction, and the owner's own wallet signs or sends it.

It also has a recovery mode: it reads the contracts through any RPC and builds unsigned exit transactions with no Closari service running. See "Recovery mode" below and `docs/keep-access-to-your-funds.md`.

Design: `docs/superpowers/specs/2026-12-20-closari-m6-mcp-design.md`.

## Tools

22 tools.

| Tool                         | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `closari_get_calendar`       | Trading sessions between two dates: the on-chain session and the reference table, early closes, skipped tokens and whether the day is listed.                                                                                                                                                                                                                                                                                                                                 |
| `closari_list_markets`       | Markets with their edges, latest prices (implied chances), volume, state, halt time and the settlement rule. Filter by date, ticker, format or state; page with cursor.                                                                                                                                                                                                                                                                                                       |
| `closari_get_market`         | One market: its full configuration, live prices at the chain head, final information and the settlement rule in plain words.                                                                                                                                                                                                                                                                                                                                                  |
| `closari_quote`              | The contract's own quote for buying or selling shares of one outcome at one pinned block: cost or proceeds, fee, average price and the prices before and after. Read only; nothing is sent.                                                                                                                                                                                                                                                                                   |
| `closari_get_history`        | Price series per outcome for one market: every trade, or 1m, 5m, 15m, 1h or 1d buckets, at most 2,000 points.                                                                                                                                                                                                                                                                                                                                                                 |
| `closari_build_trade`        | Builds a buy or sell for the owner and gives an intent id, EIP-712 typed data for the owner's wallet to sign (EIP-3009 or Permit2) and a direct transaction the owner can send instead. Sells are direct only. In recovery mode, sells are built from the chain without the Closari API, and buys are refused. This server signs nothing and holds no key. The contracts have not had an external review yet.                                                                 |
| `closari_relay_signed_trade` | Sends a buy that the owner signed from closari_build_trade. The relayer pays the gas and cannot change any field of the trade. Daily relay caps apply. The contracts have not had an external review yet.                                                                                                                                                                                                                                                                     |
| `closari_get_positions`      | An account's open positions, the USDG it can claim now (read live from the chain) and deferred claims. In recovery mode it is read from the chain without the Closari API, with the LP balance and stake.                                                                                                                                                                                                                                                                     |
| `closari_get_account`        | An account's positions, claimable amounts, profit and loss per market (estimates before final), staking, LP balance, queued withdrawals and relays used today.                                                                                                                                                                                                                                                                                                                |
| `closari_build_claim`        | One claim transaction per market where the account has USDG to claim now, deferred claims (claims a frozen wallet could not take earlier) included. Anyone may send them; the payout always goes to the account. Works without the Closari API in recovery mode.                                                                                                                                                                                                              |
| `closari_get_intent_status`  | The status of a trade intent by its id: built, sent, mined, reverted, dropped, superseded, mode changed, expired or unknown, with the safe next step. Use it before sending a signed intent again.                                                                                                                                                                                                                                                                            |
| `closari_build_lp_claim`     | The claimWithdrawal call that pays an LP payout the pool owes to a receiver (owedWithdrawal), for example after a refused payout. Anyone may send it; the payout always goes to the receiver. Works without the Closari API in recovery mode.                                                                                                                                                                                                                                 |
| `closari_build_lp_withdraw`  | Builds a house pool exit for the LP share owner: instant (withdrawInstant, paid now from free cash less the pool's exit fee, with a least amount of USDG) or queued (requestWithdraw, no exit fee, paid by the pool in queue order). The owner sends it from their own wallet. Works without the Closari API: in recovery mode it is built from the chain.                                                                                                                    |
| `closari_build_unstake`      | Builds unstake(amount) on the CLSR staking contract for the staker to send; pending stake is taken before mature stake. Always built from the chain, so it works without the Closari API; it needs CLOSARI_RPC_URL and CLOSARI_FACTORY.                                                                                                                                                                                                                                       |
| `closari_recovery_info`      | How to reach funds without Closari's services: the mode in effect and why, whether the Closari API answers, the contracts found from the factory, the scanned blocks, every permissionless exit with who may call it and when, and the settlement safety nets. With an account, what it can exit now. Works without the Closari API. Read only.                                                                                                                               |
| `closari_get_settlement`     | The settlement record of one stock and day as Chainlink round evidence: the close round, the round after it, the guard values, the tie band, the void reason and every market's outcome, re-checked here on the record alone, or against the Chainlink feed when CLOSARI_RPC_URL is set.                                                                                                                                                                                      |
| `closari_get_builder`        | A builder address's fee rebates per market, the markets it can claim and the claim calldata.                                                                                                                                                                                                                                                                                                                                                                                  |
| `closari_get_pool`           | The house pool: free and reserved USDG, both NAVs, NAV per share, limits, the withdrawal queue, the most the newest listed day can cost, and the measured pool return of the last 7 and 30 days. The Closari team funds the pool. It takes no deposits from anyone else. The pool can lose; no rate of growth is promised. A change to the contracts' settings waits in a timelock: 1 hour during the launch period, 48 hours after it. The summary gives the delay in force. |
| `closari_get_status`         | Indexer progress, open and recent alerts, settlement of the last 5 trading days, the USDG signing mode, relay state and the geofence mode.                                                                                                                                                                                                                                                                                                                                    |
| `closari_get_stats`          | Launch metrics by trading day: unique trading wallets, volume, active markets and safety stops, with the published growth targets when there are any (thresholdsNote says why there are none).                                                                                                                                                                                                                                                                                |
| `closari_check_access`       | Whether this API refuses new positions for the caller's jurisdiction, the geofence mode and what stays open.                                                                                                                                                                                                                                                                                                                                                                  |
| `closari_create_api_key`     | Creates an anonymous API key for higher rate limits. It is shown once and only its hash is kept. No email or identity.                                                                                                                                                                                                                                                                                                                                                        |

Every tool description ends with the same rule text:

> Close means Closari's settlement price: the Chainlink price at the bell, accurate to ±0.5%. It is the last Chainlink round for the stock token written at or before 16:00 ET (13:00 on early-close days), in stock-token terms; it is not the exchange's closing print. Trading ends at each market's haltTs, when the US market opens on that day (9:30 ET); the result follows after the close. The market is voided if a strike or range edge lies within 0.5% of the settlement price; if a split, dividend or other corporate action touches the stock token that day, or its price feed is paused; if the last round is more than about a day old, or is more than double or less than half the day's reference price; or if no usable round is recorded within two hours of the bell. A voided market pays every position at its void prices, not at cost: when a strike or range edge is that close, or after a corporate action, the market's opening prices, otherwise its 60-minute average before the halt. The guardian, which belongs to the same team that funds the pool, can also void a market before its trading ends. That is meant for an unscheduled exchange closure, but the contract does not check the reason. The void prices are then the average over the market's whole trading life.

## Run it

Two transports, one tool set.

- **stdio**, for an agent that runs the server locally: `bun run mcp:stdio` from the repository root (or `bun run apps/mcp/src/stdio.ts`). stdout carries the protocol; logs are JSON lines on stderr.
- **Streamable HTTP**, for a hosted endpoint: `bun run mcp:http`. It listens on `MCP_HOST:MCP_PORT` (default `127.0.0.1:18640`), serves `POST /mcp` and `GET /healthz`, is stateless, and caps request bodies at 256 KiB. Put it behind a reverse proxy; see `infra/README.md`, "MCP server (M6)".

Both need the API (`CLOSARI_API_URL`, default `http://127.0.0.1:18620`), except in recovery mode, which needs only an RPC and the factory address (see "Recovery mode"). `bun run mcp:recovery` is `stdio.ts --recovery`; use it to check that the server starts. A stdio server cannot be attached to, so an MCP client must start it: use the config under "Recovery mode", or `"command": "bun"` with `"args": ["run", "mcp:recovery"]` and the working directory set to `<repo>`, if the client supports one.

Operators: the runbook is `infra/runbook-mcp.md`.

### stdio client config

Placeholders only:

```json
{
  "mcpServers": {
    "closari": {
      "command": "bun",
      "args": ["run", "<repo>/apps/mcp/src/stdio.ts"],
      "env": { "CLOSARI_API_URL": "https://<api-host>", "CLOSARI_API_KEY": "cls_<key>" }
    }
  }
}
```

## Environment variables

| Variable                                                    | Transport | Meaning                                                                                                                                                  |
| ----------------------------------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CLOSARI_API_URL`                                           | both      | API base URL, default `http://127.0.0.1:18620`; http or https only                                                                                       |
| `CLOSARI_API_KEY`                                           | stdio     | Optional `cls_...` key, sent as `Authorization: Bearer`. Refused at start-up if malformed, and refused on HTTP, where each caller's own key is forwarded |
| `CLOSARI_API_TIMEOUT_MS`                                    | both      | Default 15000                                                                                                                                            |
| `CLOSARI_BUILDER`                                           | both      | Optional default builder address for trade builds; a tool input overrides it                                                                             |
| `CLOSARI_MODE`                                              | both      | `auto` (default), `api` or `recovery`. See "Recovery mode". stdio's `--recovery` flag sets `recovery`                                                    |
| `CLOSARI_RPC_URL`                                           | both      | An RPC for the chain, http or https. Never logged, since it can hold a provider key. Needed with `CLOSARI_FACTORY` for the chain tools and recovery mode |
| `CLOSARI_FACTORY`                                           | both      | The factory address. The pool, oracle, staking and USDG are found from it. Set it together with `CLOSARI_RPC_URL`                                        |
| `CLOSARI_START_BLOCK`                                       | both      | Where the scan of the factory's `DayListed` logs starts. Default 0. Set it to the factory's deployment block: a scan from 0 is slow on a public RPC      |
| `MCP_HOST`, `MCP_PORT`                                      | HTTP      | Default `127.0.0.1`, `18640`                                                                                                                             |
| `MCP_TRUSTED_PROXY_CIDRS`                                   | HTTP      | Peers whose `X-Real-IP` (only that header; a valid IP address) and geo headers are believed. Default `127.0.0.1/32,::1/128`                              |
| `MCP_COUNTRY_HEADER`, `MCP_REGION_HEADER`, `MCP_ASN_HEADER` | HTTP      | Incoming header names from the proxy. Defaults are the API's names                                                                                       |
| `API_COUNTRY_HEADER`, `API_REGION_HEADER`, `API_ASN_HEADER` | HTTP      | Outgoing header names. Defaults are the API's names                                                                                                      |
| `MCP_ALLOWED_HOSTS`, `MCP_ALLOWED_ORIGINS`                  | HTTP      | Comma lists for Host and Origin validation, default loopback names only. A foreign Host, or an Origin that is sent, gets 403                             |

## Signing a trade

`closari_build_trade` gives an `intentId` and `typedData` (EIP-712, EIP-3009 or Permit2), plus a `direct` transaction the owner can send instead. Sign `typedData` with the owner's wallet, then call `closari_relay_signed_trade` with `intentId` and the signature. The relayer pays the gas and cannot change any field of the trade. Sells are direct only.

The typed data is JSON-safe (big numbers are strings). With a wallet that speaks JSON-RPC, pass it to `eth_signTypedData_v4`. With viem, convert it before signing:

```ts
import { toViemTypedData } from "@closari/mcp";

const signature = await account.signTypedData(toViemTypedData(built.typedData));
```

`direct.gas` is already the gas limit to use, with a margin over the node's estimate. For the sign-and-relay path, do not send `direct` from an EIP-3009 or Permit2 build: its `approve` (null in EIP-3009 mode) targets Permit2, not the market. To send the owner's own transactions instead, call `closari_build_trade` again with `mode: "direct"` and send its `approve` (when present) and then its `direct` from the owner.

## Recovery

For an agent that signed or sent something and is not sure what happened. These flows use `closari_get_intent_status`, `closari_build_claim` and `closari_build_lp_claim`.

`closari_get_intent_status(intentId)` reads the API's `GET /v1/intents/:intentId` (added in M5a Task 10) and gives one status. The rule that matches in this order wins.

| Status         | When                                                                                                          | Next step                                                                                                                                                   |
| -------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MINED`        | The relay row is `mined`                                                                                      | Nothing to do; `closari_get_positions` shows the shares                                                                                                     |
| `SENT`         | The relay row is `sent` (broadcast, no receipt yet)                                                           | Wait and check again; do not build a new trade for the same purpose yet                                                                                     |
| `REVERTED`     | The relay row is `reverted`                                                                                   | Nothing was traded and the owner paid no gas. Never send this intent again. Check the market and build a new trade (a new intent) if it still trades        |
| `SUPERSEDED`   | The relay row is `superseded`, or `executed` is true (the nonce was used by another sender or a cancellation) | Do not send it again; check `closari_get_positions` for the owner                                                                                           |
| `DROPPED`      | The relay row is `dropped` (never broadcast)                                                                  | Send the same `intentId` and signature again, or build again with mode `direct`                                                                             |
| `MODE_CHANGED` | The signing mode changed since the build                                                                      | Build the trade again                                                                                                                                       |
| `EXPIRED`      | The deadline has passed, or the stored intent was purged with no relay row                                    | Build the trade again; the old signature can never execute                                                                                                  |
| `BUILT`        | Anything else                                                                                                 | Sign and relay it. If it may already have been sent to the relay, send the same intent and signature again (it executes at most once), never a direct trade |
| `UNKNOWN`      | The API answers `NOT_FOUND`                                                                                   | Never built here, or purged after its deadline. Check `closari_get_positions`; build again if needed                                                        |

The five flows:

1. **Interrupted after signing.** Check `closari_get_intent_status`. Resend the same `intentId` and signature only when the status is `BUILT` or `DROPPED`. A resend never executes twice: on chain the intent hash is the EIP-3009 nonce or the Permit2 witness nonce. If the relay answers `RELAY_DUPLICATE`, `closari_relay_signed_trade` reads the status and gives it as a successful result with `duplicate: true` and `executed` (true only for `SENT`, `MINED` or `SUPERSEDED`). The API writes a relay row only after broadcast, so right after `RELAY_DUPLICATE` a relay still in flight shows as `BUILT`; on that path the next step is "A relay of this intent may be in progress; check closari_get_intent_status again shortly; do not send a direct trade." After `API_UNREACHABLE` or `API_TIMEOUT` on a relay, the error says to check the status before resending, and to resend the same intent and signature, never a direct trade; the client never retries a relay by itself. Once an intent may have reached the relay, never send a direct trade for the same purpose: a direct `buy()` is not covered by the intent nonce, so if the relay lands too, the owner holds two positions.
2. **Relay refused.** For each refusal below, build again with mode `direct` and send `approve` (when present) and then `direct` from the owner.
3. **Trade reverted or deadline passed.** Nothing executed. Read the market again, quote again and build a new trade. Never reuse an expired intent.
4. **Market payouts.** `closari_build_claim(account)` gives one `claim(account)` per market with something claimable, deferred claims included. Anyone may send them; the payout goes to the account.
5. **LP payouts.** `closari_build_lp_claim(receiver)` gives `claimWithdrawal(receiver)` when `owedWithdrawal` is above zero. It is never geofenced.

Relay refusal codes and what to do:

| Code                                  | Meaning                                                       | Fallback                                                                                        |
| ------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `RELAY_DISABLED`                      | The relayer has no key, is switched off or is paused          | Build again with mode `direct` and send it from the owner                                       |
| `RELAY_ACCOUNT_CAP`                   | The owner's daily relay cap is used                           | Same                                                                                            |
| `RELAY_CONNECTION_CAP`                | The internet connection's daily relay cap is used             | Same                                                                                            |
| `RELAY_GLOBAL_CAP`                    | The relayer's daily cap is used                               | Same                                                                                            |
| `RELAY_ORDER_TOO_SMALL`               | The buy costs less than `minGross` in the error's details     | Build a larger trade, or again with mode `direct`                                               |
| `RELAY_OWNER_CONTRACT`                | The owner address has code (a contract or an EIP-7702 wallet) | Same                                                                                            |
| `RELAY_GAS_LIMIT`                     | The trade needs more gas than the relayer allows              | Same                                                                                            |
| `RELAY_FEE_CAP`                       | The network fee is above the relayer's cap                    | Retry later, or build again with mode `direct`                                                  |
| `RELAY_DUPLICATE`                     | This intent was already sent to the relay                     | Not an error from the MCP tool: the intent status is given instead. Never a direct trade for it |
| `USDG_MODE_CHANGED`, `INTENT_EXPIRED` | The signing mode changed, or the deadline passed              | Build the trade again                                                                           |

## Recovery mode

Closari holds no recovery power. A user reaches their funds without any Closari service, with an RPC URL, the factory address and their own wallet. In recovery mode this server reads state from the contracts and gives **unsigned** transactions for every permissionless exit. It signs nothing, holds no key and has no exit that a user could not make with any wallet. The full user guide, including the contract-by-contract exit table, is `docs/keep-access-to-your-funds.md`.

**Modes.** `CLOSARI_MODE` (or `--recovery` on stdio) sets one of three:

- `auto` (default): the API is tried before the chain. When it is unreachable, times out, or a gateway answers 502, 503 or 504 for it (the client retries a read once on a network error or a 502 or 503, never on a timeout), and the chain is configured, the tool runs from the chain, and the API is then skipped for 60 seconds. The result says why. A buy ignores the 60-second skip: `closari_build_trade` with `side: "buy"` always tries the API and gives `RECOVERY_EXITS_ONLY` only when its own API attempt finds the API down.
- `api`: the API for every tool that has an API path. The chain is read only by the chain-only tools (`closari_build_unstake`, `closari_recovery_info`), which need no API and report mode `recovery`, and, when the chain is configured, by `closari_build_lp_withdraw` for the pool's LP share decimals (see below) and by `closari_get_settlement`, which checks the record against the Chainlink feed.
- `recovery`: the API is never called. `CLOSARI_RPC_URL` and `CLOSARI_FACTORY` are required; a missing one is a start-up error.

Recovery mode is meant to run locally, for the user. A hosted endpoint normally leaves `CLOSARI_RPC_URL` and `CLOSARI_FACTORY` unset: if an operator sets them, the RPC's quota is shared by every caller of that endpoint.

**What works in recovery mode.**

| Tool                        | From the chain                                                                                                                                                                                                                                                                            |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `closari_get_positions`     | Positions, what is claimable now (deferred claims cannot be told apart, so they are included and `deferred` is empty), LP balance and stake                                                                                                                                               |
| `closari_build_claim`       | One `claim(account)` per market with `claimable(account)` above zero                                                                                                                                                                                                                      |
| `closari_build_lp_claim`    | `claimWithdrawal(receiver)` when `owedWithdrawal(receiver)` is above zero                                                                                                                                                                                                                 |
| `closari_build_lp_withdraw` | `withdrawInstant` or `requestWithdraw`, encoded locally. The default `minAssets` is the pool's own instant quote less 0.5%. A receiver other than the owner is warned about                                                                                                               |
| `closari_build_trade`       | Sells only: `quoteSell` at the head, `minNet` from `slippageBps`, the deadline kept before the halt, gas as the estimate (500,000 when it cannot be estimated) plus 25%, plus 80,000. Buys are refused with `RECOVERY_EXITS_ONLY`                                                         |
| `closari_build_unstake`     | `unstake(amount)`, always local                                                                                                                                                                                                                                                           |
| `closari_recovery_info`     | The mode in effect and why, whether the API answers, the contracts found from the factory, the scanned range, the exits and the settlement safety nets (`settleClose`, `voidExpired`, `settleMarkets`, `distribute`, `sweep`, `processQueue`). `claimMany(accounts)` is listed, not built |

With `CLOSARI_MODE=recovery`, every other tool gives `RECOVERY_UNSUPPORTED` with the list above. In `auto` mode a tool with no chain path still calls the API, so it gives the API's error when the API is down.

Chain-built positions and sells show a display label for each outcome from the market's kind: ABOVE "yes, above the strike" (1) or "no" (0), RANGE "bucket N". A claim does not clear a market's shares, so a settled market with nothing claimable is labelled "nothing to claim (claimed or lost)", and the summary counts only settled holdings with something to claim.

**How the chain is read.** The server needs only the factory: it finds the pool, oracle, staking and USDG from it. The market set comes from the factory's `DayListed` logs, read in adaptive pages from `CLOSARI_START_BLOCK` and cached in the process. An account's markets come from `Trade` logs filtered by the indexed `owner` topic, kept only when the log's address is a market the factory listed. State is read at one pinned head block. An RPC failure gives `CHAIN_UNAVAILABLE`, never the RPC's own text. Scans run one at a time and at most 8 reads at once; a call that waits more than 30 seconds for the scan lock or a read slot gives `CHAIN_UNAVAILABLE`. Set `CLOSARI_START_BLOCK` to the factory's deployment block.

**Reporting.** Every tool result, errors included, carries `mode: "api" | "recovery"` in `structuredContent`. The one exception is an input that fails the tool's schema: the MCP SDK refuses it before the tool runs, and that "Input validation error" result has no `mode`. A recovery-mode text starts with "[recovery mode]" and, under `auto`, says why.

**API mode with a chain configured.** `closari_build_lp_withdraw` reads the pool's `decimals()` from the chain, so the LP share amount is converted with the pool's own decimals. If the chain cannot be read, or does not answer within 2 seconds, it uses the decimals in the API's pool response, and then the pool's fixed 6.

Client config for recovery mode (placeholders only):

```json
{
  "mcpServers": {
    "closari-recovery": {
      "command": "bun",
      "args": ["run", "<repo>/apps/mcp/src/stdio.ts", "--recovery"],
      "env": {
        "CLOSARI_RPC_URL": "<rpc url>",
        "CLOSARI_FACTORY": "<factory address>",
        "CLOSARI_START_BLOCK": "<factory deployment block>"
      }
    }
  }
}
```

## Units

- `outcome` is a number, never a name. ABOVE: 1 means the settlement price is strictly above the strike, 0 means not above (a settlement price within 0.5% of the strike voids the market). RANGE: buckets ascend from 0, and the index is the number of edges below the price. So "yes" on an ABOVE market is outcome 1.
- Inputs are whole units, as decimal strings: `shares: "2.5"`, `maxTotal: "1.25"`, up to 6 decimals. The server converts them to base units before it calls the API.
- Outputs keep the API's base units: USDG and shares have 6 decimals, prices are WAD (18 decimals), and a price is the market's implied chance. A `display` block shows readable values and is for display only; the base-unit strings in `data` are authoritative.

## Errors

A failed call is a tool result with `isError: true` and text `<CODE>: <message>`. API codes pass through. The server adds `API_UNREACHABLE`, `API_TIMEOUT`, `API_BAD_RESPONSE`, `BAD_INPUT` and `INTERNAL`, and for the chain and recovery mode `CHAIN_UNAVAILABLE`, `RECOVERY_UNSUPPORTED`, `RECOVERY_EXITS_ONLY` and `CHAIN_NOT_CONFIGURED`; an input that fails its schema is refused before any API call.

| Code                   | Meaning                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------- |
| `CHAIN_UNAVAILABLE`    | The chain could not be read through `CLOSARI_RPC_URL`. Try again or use another RPC                     |
| `RECOVERY_UNSUPPORTED` | The tool needs the Closari API, and recovery mode covers exits only. The hint lists the tools that work |
| `RECOVERY_EXITS_ONLY`  | A buy was asked for in recovery mode. It builds sells, claims, LP withdrawals and unstaking only        |
| `CHAIN_NOT_CONFIGURED` | The tool needs `CLOSARI_RPC_URL` and `CLOSARI_FACTORY`                                                  |

Built from the chain, a call that the contract would refuse gives `SIMULATION_REVERTED` with `details.error` set to the contract's error name. A market that no longer trades gives `MARKET_NOT_TRADING`, a halted one `MARKET_HALTED`, and an address that is not a listed market `NOT_FOUND`.

Trading in a market ends at its `haltTs`, when the US market opens on its day. Until the result after the close the market keeps the state `TRADING`, and its shares can be neither sold nor claimed. `openForTrading` in `display` says whether a trade is possible now, and a trade built after the halt gives `MARKET_HALTED`.

`GEO_BLOCKED` means the API refuses new positions (buys and relays) for the caller's jurisdiction. Reading, selling, claiming and LP withdrawals stay open. The contracts cannot be geofenced; this is a policy of the API. `RATE_LIMITED` can be eased with a free API key from `closari_create_api_key`.

## Tests

- `bun test apps/mcp/test/unit`: unit tests, including both transports against a stub API, and recovery mode with the API unreachable and a fake chain.
- `bun run mcp:e2e`: runs `apps/mcp/test/e2e`, which holds two files.
  - `mcp.e2e.test.ts`: the end-to-end run on the M5a anvil stack (list, quote, build, sign, relay, positions, claim). It skips with a warning until `apps/api/test/stack.ts` is on the branch, and it needs `TEST_DATABASE_URL`.
  - `recovery.e2e.test.ts`: recovery mode on anvil with no Closari API. A day is listed, the user buys directly, the keeper settles, and through recovery mode the user reads positions, sells on a trading market, claims, withdraws LP shares (queued, instant and the owed payout) and unstakes, each sent with the user's own key. A listener on the API URL counts requests and none may arrive. The keeper runs with its trader claims turned off (`CLAIM_TRADERS=false`), so the MCP builds the claim. It needs Foundry's `anvil` on `PATH` and initialised git submodules (`git submodule update --init --recursive`) for the contract build, and it skips with a message when `anvil` is missing or `SKIP_ANVIL=1`. To run only this file: `bun test apps/mcp/test/e2e/recovery.e2e.test.ts --timeout 900000`.
- `bun run checks` includes `check-mcp-copy.ts`, which scans every tool and field description and message, the string literals of `src/tools/*.ts` and `src/mode.ts`, and this README, the runbook and the funds document against the copy rules.
