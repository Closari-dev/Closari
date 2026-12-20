# @closari/mcp

A Model Context Protocol server that lets an agent read Closari markets, get quotes, build trades and claims, and relay a signed trade. Every tool is a thin wrapper over the public Closari API (`/v1`). The server never holds a key: a trade tool gives typed data or a transaction, and the owner's own wallet signs or sends it.

Design: `docs/superpowers/specs/2026-12-20-closari-m6-mcp-design.md`.

## Tools

| Tool                         | What it does                                                                                                                                                                                                                                               |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `closari_get_calendar`       | Trading sessions between two dates: the on-chain session and the reference table, early closes, skipped tokens and whether the day is listed.                                                                                                              |
| `closari_list_markets`       | Markets with their edges, latest prices (implied chances), volume, state, halt time and the settlement rule. Filter by date, ticker, format or state; page with cursor.                                                                                    |
| `closari_get_market`         | One market: its full configuration, live prices at the chain head, final information and the settlement rule in plain words.                                                                                                                               |
| `closari_quote`              | The contract's own quote for buying or selling shares of one outcome at one pinned block: cost or proceeds, fee, average price and the prices before and after. Read only; nothing is sent.                                                                |
| `closari_get_history`        | Price series per outcome for one market: every trade, or 1m, 5m, 15m, 1h or 1d buckets, at most 2,000 points.                                                                                                                                              |
| `closari_build_trade`        | Builds a buy or sell for the owner and gives an intent id, EIP-712 typed data for the owner's wallet to sign (EIP-3009 or Permit2) and a direct transaction the owner can send instead. Sells are direct only. This server signs nothing and holds no key. |
| `closari_relay_signed_trade` | Sends a buy that the owner signed from closari_build_trade. The relayer pays the gas and cannot change any field of the trade. Daily relay caps apply.                                                                                                     |
| `closari_get_positions`      | An account's open positions, the USDG it can claim now (read live from the chain) and deferred claims.                                                                                                                                                     |
| `closari_get_account`        | An account's positions, claimable amounts, profit and loss per market (estimates before final), staking, LP balance, queued withdrawals and relays used today.                                                                                             |
| `closari_build_claim`        | One claim transaction per market where the account has USDG to claim now. Anyone may send them; the payout always goes to the account.                                                                                                                     |
| `closari_get_settlement`     | The settlement proof of one stock and day: the Pyth update bytes, tier, publish time, Chainlink cross-check, void reason and every market's outcome, re-verified here with the offline verifier.                                                           |
| `closari_get_builder`        | A builder address's fee rebates per market, the markets it can claim and the claim calldata.                                                                                                                                                               |
| `closari_get_pool`           | The house pool: free and reserved USDG, both NAVs, NAV per share, limits, the withdrawal queue and past changes in NAV per share over stated windows. The pool can lose; no rate of growth is promised.                                                    |
| `closari_get_status`         | Indexer progress, open and recent alerts, settlement of the last 5 trading days, the USDG signing mode, relay state and the geofence mode.                                                                                                                 |
| `closari_get_stats`          | Launch metrics by trading day against their published thresholds: unique trading wallets, volume, active markets and safety stops.                                                                                                                         |
| `closari_check_access`       | Whether this API refuses new positions for the caller's jurisdiction, the geofence mode and what stays open.                                                                                                                                               |
| `closari_create_api_key`     | Creates an anonymous API key for higher rate limits. It is shown once and only its hash is kept. No email or identity.                                                                                                                                     |

Every tool description ends with the same rule text:

> Close means Closari's settlement price: Pyth's price in the session's close second, in stock-token terms, cross-checked against Chainlink; it is not an exchange print. Trading halts at each market's haltTs, 10 minutes before the session close (15:50 ET on a full day). If no valid price arrives in time or the price is within its confidence band of an edge or of the open, the market is voided and every position is paid at the market's void prices (its 60-minute average before the halt), not at cost.

## Run it

Two transports, one tool set.

- **stdio**, for an agent that runs the server locally: `bun run mcp:stdio` from the repository root (or `bun run apps/mcp/src/stdio.ts`). stdout carries the protocol; logs are JSON lines on stderr.
- **Streamable HTTP**, for a hosted endpoint: `bun run mcp:http`. It listens on `MCP_HOST:MCP_PORT` (default `127.0.0.1:18640`), serves `POST /mcp` and `GET /healthz`, is stateless, and caps request bodies at 256 KiB. Put it behind a reverse proxy; see `infra/README.md`, "MCP server (M6)".

Both need the API (`CLOSARI_API_URL`, default `http://127.0.0.1:18620`).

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

## Units

- Inputs are whole units, as decimal strings: `shares: "2.5"`, `maxTotal: "62.80"`, up to 6 decimals. The server converts them to base units before it calls the API.
- Outputs keep the API's base units: USDG and shares have 6 decimals, prices are WAD (18 decimals), and a price is the market's implied chance. A `display` block shows readable values and is for display only; the base-unit strings in `data` are authoritative.

## Errors

A failed call is a tool result with `isError: true` and text `<CODE>: <message>`. API codes pass through. The server adds `API_UNREACHABLE`, `API_TIMEOUT`, `API_BAD_RESPONSE`, `BAD_INPUT` and `INTERNAL`; an input that fails its schema is refused before any API call.

`GEO_BLOCKED` means the API refuses new positions (buys, relays and pool deposits) for the caller's jurisdiction. Reading, selling, claiming and LP withdrawals stay open. The contracts cannot be geofenced; this is a policy of the API. `RATE_LIMITED` can be eased with a free API key from `closari_create_api_key`.

## Tests

- `bun test apps/mcp/test/unit`: unit tests, including both transports against a stub API.
- `bun run mcp:e2e`: the end-to-end run on the M5a anvil stack (list, quote, build, sign, relay, positions, claim). It skips with a warning until `apps/api/test/stack.ts` is on the branch, and it needs `TEST_DATABASE_URL`.
- `bun run checks` includes `check-mcp-copy.ts`, which scans every tool and field description and message against the copy rules.
