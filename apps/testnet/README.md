# @closari/testnet

Public access to the test network (anvil, chain 31337). anvil must never be reachable from outside: it obeys anybody. This small service stands in front of it, on loopback behind the proxy, and passes on only what a visitor needs. Test money only, no real value.

Run: `bun run testnet` with `infra/shared-host/testnet.env.example`. It refuses to start on any chain but 31337. Install steps: `infra/README.md`, "Public test network". Tests: `bun test apps/testnet/test/unit` and `bun run testnet:e2e` (needs Foundry and built contracts).

## `POST /rpc`

JSON-RPC, single or a batch of up to 20. `src/methods.ts` is the whole list of methods; any other name is error `-32601`, and the match is exact. Nothing a visitor sends is passed on as it came: each request is written anew from checked values.

- `eth_call` and `eth_estimateGas` need a target contract, take no state or block overrides, and always run with a gas limit (10,000,000 for a call, the transaction limit for an estimate). anvil itself sets no limit on the figure in a request.
- `eth_getLogs` covers at most `LOG_RANGE_MAX` blocks. One HTTP request gets at most 3 MB of answers. Error `-32005` means ask for less.
- "pending" is read as "latest", except in `eth_getTransactionCount`.

`eth_sendRawTransaction` takes a signed transaction when all of this holds:

- it is signed for chain 31337, of type legacy, EIP-2930 or EIP-1559, in its standard form, at most 2 KB, with a gas limit of at most `MAX_TX_GAS`;
- its sender is not one of anvil's ten public accounts, and its call data names none of them. Their keys are known to everyone, and they hold the test network's roles and the pool's opening shares. A signed approval by one of them could otherwise ride in somebody else's transaction;
- it carries no EIP-7702 authorisation and deploys no contract;
- it goes to a Closari contract, to Permit2, to the test USDG (transfer, approve, permit and the like) or is a plain transfer. The test network's stand-ins for USDG, the price feeds and the stock tokens have switches open to anybody, so a visitor's contract, or a direct call, could stop the network for everyone;
- its nonce is at most 8 ahead, and its sender can pay for it.

## `POST /faucet`

`{"address": "0x…"}` sends 0.05 test ETH and 1,000 test USDG, once a day (UTC) per address and per client address (IPv6 per /64), up to `FAUCET_DAILY_MAX` payments a day. The answer holds the two transaction hashes. Errors are `{"error": {"code", "message"}}`: `BAD_REQUEST`, `BAD_ADDRESS`, `ORIGIN`, `REFUSED`, `ALREADY`, `TOO_MANY`, `DAY_FULL`, `BUSY`, `OFF`, `FAILED`.

Payments run one at a time, and the chain id is asked before each. A browser may call it from `SITE_ORIGINS` only. `FAUCET_STATE_FILE` keeps the day's list over a restart, as keyed hashes; a new test chain starts a new list. Without `FAUCET_PRIVATE_KEY` the faucet is off.

## Price mirror

`src/mirror/main.ts` is a second program with its own unit and key: every 15 s it reads the listed tickers' Chainlink proxies on chain 4663 (`contracts/config/assets.4663.json`), and copies each new round to the ticker's stand-in feed, oldest to newest, with the same answer and `updatedAt`. It never writes a round older than the stand-in's latest or one ahead of the local chain's time, and it asks for the chain id before each write. At its very start on a chain it replaces the made-up prices. `--start-prices NVDA,TSLA` prints the real prices for `DeployLocal`. Install steps: `infra/README.md`, "Real prices on the test network".

## Limits

Per client address and minute: `RPC_PER_MINUTE` (a read costs 1 to 10), `SEND_PER_MINUTE` transactions (`SEND_PER_DAY` a day) and 10 faucet requests. `SEND_PER_MINUTE_TOTAL` and `SEND_PER_DAY_TOTAL` count all visitors together and only transactions that passed every check, and `MAX_INFLIGHT` requests at most work on the node at once. The client address is `X-Real-IP`, and only from a peer in `TRUSTED_PROXY_CIDRS`.
