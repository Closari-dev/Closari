# Closari M5b: wallet-connected site, design

Date: 2026-12-20. Status: written for the M5b plan with controller defaults. The user asked for the project to be
built without check-in questions, so every call below is recorded as a controller default. Builds on the M5a design
(`2026-12-20-closari-m5a-indexer-api-design.md`), whose §8 API and §9 "What M5b consumes" are the contract this
milestone builds against. The M1 spec's "Interface change log" stays binding. The M4 spec's §10 gas-margin item
and the M7 spec's LP and staking views are honoured here.

Sources:

- M5a spec §8: REST `/v1`, envelope, error catalogue, stream, geofence, build and relay.
- M1 change log entries that name the M5 app:
  - LP screens: `claimWithdrawal(address)`, `owedWithdrawal`, `WithdrawDeferred`, `WithdrawClaimed`;
  - staking screen: `pendingOf`, `tiers`;
  - claims: `claimable`, `finalInfo`.
- Overview §2 and §5 to §10, for flows, fees, LP, staking, gasless entry and the geofence. Overview §14 governs every
  UI string.
- The design record of the existing site, which sets the visual system.

## 1. Goal and scope

M5b turns `apps/site` into a wallet-connected app on top of the M5a API, without rewriting the site. The editorial
site, the gallery and the paper terminal stay as they are. A build that has no complete network configuration is
the paper site, byte for byte in behaviour.

In scope:

- **Wallet.** viem with EIP-6963 injected-wallet discovery, presented as a curated list of popular wallets (B40). Chain switching to Robinhood Chain (4663) or the local
  devnet (31337), chosen by config.
- **Live terminal.** Live quotes from the API. Buys go through the API build plus an EIP-3009 or Permit2 signature,
  then relay when relay is enabled; otherwise they are sent directly. Sells are always sent directly. Gas margin is
  25%, and never below 20%.
- **Portfolio.** Positions, claimable amounts, deferred claims and claims, P&L labelled as analytics, and builder
  rebates when the account has any.
- **Settlement.** The proof bundle, with in-browser verification by `@closari/core`'s verifier. Each verification
  level is described by exactly what it checks.
- **Pool.** Deposit, instant withdrawal, queued withdrawal, `claimWithdrawal(address)` and both NAVs. Only past
  changes in NAV per share over a stated window are shown, never a rate.
- **Staking.** `pendingOf`, `matureOf`, the tier against `tiers()`, stake and unstake, plus API keys and the stake
  link.
- **Geofence.** `/v1/geo` is read. Blocked users can still sell, claim, withdraw and unstake.
- **Status and stats pages** from `/v1/status` and `/v1/stats`.
- **Security headers.** A CSP and security headers for the dev server, the preview server and the documented nginx
  block.
- **Paper mode** stays as the fallback when no chain or API is configured.
- **Tests.** Unit tests, a Playwright smoke test against a local devnet and API, and a site copy check in
  `bun run checks`.

**No contract or interface changes.** No `I*.sol` file and no contract source changes. No server code changes: M5a
owns `apps/api` and `apps/indexer`.

**M5a is still being built.** Its API code does not exist yet on this branch. M5b builds against the M5a spec with
hand-written types and fixtures. The Playwright smoke runs against a spec-faithful stub API backed by a real anvil
devnet (§10.2). When M5a lands, the parent session merges it in, and the follow-ups in §13 swap the stub for the real
API and the hand-written types for the exported `AppRouter` type.

## 2. Decisions taken

Every row is a controller default.

| # | Topic | Decision | Basis |
|---|---|---|---|
| B1 | Rewrite or extend | Extend. Existing `.jsx` files keep their code; new code sits in `src/live/` (TypeScript, no React) and `src/app/` (TSX). Existing files change only at integration points: router, header, `index.html` theme script | controller default |
| B2 | TypeScript | Yes, for new code only. `apps/site/tsconfig.json` uses `strict`, `jsx: react-jsx`, `allowJs` with `checkJs: false` (so TSX can import the existing JSX), and `noEmit`. `bun run typecheck` gains the site. Vite compiles TS with esbuild | controller default |
| B3 | Config | Build-time Vite env, parsed and validated by `src/live/config.ts`: `VITE_CLOSARI_API_URL`, `VITE_CLOSARI_CHAIN_ID` (4663 or 31337), `VITE_CLOSARI_RPC_URL`, `VITE_CLOSARI_FACTORY`. Optional: `VITE_CLOSARI_EXPLORER_URL`, `VITE_CLOSARI_BUILDER` (default zero address), `VITE_WALLETCONNECT_PROJECT_ID`. All four required values present and valid means live mode; anything less means paper mode, and the build prints which value is missing. No URL, address or key is committed except the local devnet example | controller default |
| B4 | Paper fallback | A paper build looks and behaves exactly like today's site: no wallet button, no app navigation, no network request. A live build keeps the paper terminal at `/paper/<ticker>` and links to it when the API cannot be reached. The site's "Open the paper terminal" links lead there in a live build, and the paper terminal's own links stay under `/paper` | controller default |
| B5 | Code split | The live app (viem, the core ABIs, the verifier) loads through `React.lazy` only in live mode. The verifier loads only on the settlement page. A paper build never fetches these chunks | controller default |
| B6 | API access | REST `/v1` with a typed client (`src/live/api/`). Types are written by hand from M5a §8 until M5a lands (§13). No tRPC client dependency | controller default |
| B7 | Trust model | The API is a convenience and the chain is the authority. Before any signature or transaction, the site checks the API's data against the chain and against the order on screen (§6.4). It never sends calldata it did not encode itself | controller default |
| B8 | Direct sends | The site encodes every direct call itself from the core ABIs: buy, sell, approve, claim, pool, staking and builder claims. It simulates through the configured RPC, estimates gas and adds the margin. The API's `direct` calldata is not used | controller default |
| B9 | Gas margin | `GAS_MARGIN_BPS = 2,500`, applied to every gas estimate. A unit test fails if it drops below 2,000. Fees are left to the wallet (EIP-1559 defaults) | M4 spec §10 |
| B10 | Buy path | 1. Quote from the API. 2. Re-quote on chain at send time. 3. `POST /v1/trades/build` with `mode: auto`. 4. If the mode is `eip3009` or `permit2` and `/v1/status` shows relay enabled and not paused: check the typed data (§6.4), sign it, then `POST /v1/trades/relay {intentId, signature}`. 5. Otherwise send `buy` directly. A build that answers `RELAY_DISABLED`, `RELAY_*_CAP` or `USDG_MODE_CHANGED`, or mode `direct`, also goes direct, because nothing was signed. After a signature exists, see B39 | M5a §8.4 |
| B11 | Sell path | Always direct: `sell(outcome, shares, minNet, deadline, builder)`. Never built or relayed through the API | M5a D39 |
| B12 | Approvals | Exact amounts, never unlimited: `maxTotal` for a direct buy (spender: the market) and for a Permit2 buy (spender: Permit2); the deposit amount for the pool; the stake amount for staking. Every approval is a separate transaction the user sends | controller default |
| B13 | Order bounds | Slippage default 50 bps, settable from 10 to 500. `maxTotal = ceil(total × (10,000 + slip) / 10,000)` for buys; `minNet = floor(total × (10,000 − slip) / 10,000)` for sells. Deadline = latest block time + 120 s, capped at `haltTs − 1`. Shares are whole shares, entered as integers and sent as `n × 10^6` base units | M5a §8.4 defaults |
| B14 | Builder | `VITE_CLOSARI_BUILDER`, default the zero address, so the 5% builder share goes to the pool. Typed data from the API must name the same builder, or the site refuses to sign | Overview §8 |
| B15 | Wallet discovery | EIP-6963 `announceProvider` and `requestProvider`. Legacy `window.ethereum` is a fallback, listed only when no wallet announces itself. The last wallet's `rdns` is kept in `localStorage`, and reconnection on load uses `eth_accounts` only, never a prompt | EIP-6963 |
| B16 | WalletConnect | Not bundled. `VITE_WALLETCONNECT_PROJECT_ID` is parsed and reserved, and the wallet layer has a source interface it would plug into. The project id and the package are team and M8 items. The connect dialog does not mention WalletConnect | Task: team item |
| B17 | Chains | Chain parameters from config: id, name ("Robinhood Chain" or "Local devnet"), ETH as the native currency, the RPC and the explorer. `wallet_switchEthereumChain`, then `wallet_addEthereumChain` on error 4902. Every write is disabled on the wrong chain, with one "Switch network" action | controller default |
| B18 | Contract discovery | From `VITE_CLOSARI_FACTORY` through the configured RPC: `pool()`, `staking()`, `router()` and `oracle()` from the factory; `USDG()` from the pool; `token()` from staking; `PERMIT2()` and `WITNESS_TYPE_STRING()` from a market. Read once per session and cached in memory | M5a §4 |
| B19 | Market check | A market address from the API is used only after `factory.isMarket(address)` returns true on chain, cached per session | controller default |
| B20 | Geofence in the UI | From `/v1/geo`. Blocked: buys, pool deposits and stakes are disabled, with one plain banner. Open: sells, claims, instant and queued withdrawals, `claimWithdrawal`, unstake, and every read. If `/v1/geo` cannot be read in live mode, the site treats the caller as blocked for new positions (fail closed) and leaves exits open | M5a §8.8; Overview §10 |
| B21 | Geofence statement | The banner and the access note say this is a mitigation, not a defence, and show the region list from `@closari/core`'s `geo` | Overview §10 |
| B22 | Stream | One WebSocket to `<api>/v1/stream`, with reconnect and backoff (1 s doubling to 30 s), resubscribe on reconnect, and a heartbeat watchdog (no message for 45 s triggers a reconnect). `prices` and `trade` update the terminal; `reorg` refetches account and market data. Polling every 10 s is the fallback while the stream is down | M5a §8.5 |
| B23 | Live markets | The terminal shows the earliest date in `GET /v1/markets?state=TRADING`, and lists that date whole with `?date=` (amended 2026-12-22), so a market that ends keeps its row and its result while others of the day still trade. With nothing trading it shows the most recent listed date, with each market's state. The URL scheme stays: `/terminal/<ticker>?format=&level=`, plus `market=<address>` to pin one market. Strike levels map from sorted ABOVE edges to −5, −2, −1, +1, +2, +5% | controller default |
| B24 | Live terminal build | A new `LiveDesk` reuses the terminal's CSS classes and presentational parts, so the look is the same. The paper `Desk` is not edited | controller default |
| B25 | Verification copy | Fixed sentences per level (§7.2), all of which say what was not checked. The words "proven", "guaranteed", "trustless" and "secure" are not used about verification | Task |
| B26 | LP numbers | NAV per share at the deposit basis and at the instant basis, free cash, reserved, limits, queue and the deposit freeze. Past changes in NAV per share over 7 days, 30 days and since start, each labelled with its window and "past change, not a forecast". Never annualised, never called a rate | Overview §6 |
| B27 | LP bounds | `minShares` and `minAssets` use 50 bps slippage on values read on chain at send time (`navDeposit`, `navInstant`, `totalSupply`, `limits()`), not on API values | B7 |
| B28 | Deposits | Direct `approve` plus `deposit(assets, receiver, minShares)`. `depositWithAuthorization` is not used, because M5a does not relay deposits | M5a D39 |
| B29 | Staking reads | Read on chain through the configured RPC: `matureOf`, `pendingOf`, `discountBps`, `tiers()`, and the CLSR balance and allowance. Thresholds that are all zero show "tier thresholds not set" | M7 spec §6 |
| B30 | API keys | The staking page can create a key (`POST /v1/keys`, shown once, never stored by the site) and link it to the connected account (`POST /v1/keys/link`, EIP-712 `ClosariApiKey`). The key exists only in that page's memory | M5a §8.6 |
| B31 | Security headers | One builder (`apps/site/security-headers.mjs`) produces the CSP and headers from config. It is used by the Vite dev and preview servers, by `serve-preview.mjs`, and to write `dist/security-headers.conf` (nginx `add_header` lines). The shared-host nginx file gains the same set. The inline theme script is allowed by its SHA-256 hash | Task |
| B32 | Copy check | `scripts/checks/check-site-copy.ts` parses `apps/site/src` with the TypeScript compiler and scans every string literal, template part and JSX text against the full Overview §14 list. It runs in `bun run checks` next to the identifier-level banned-words check | Overview §14 |
| B33 | Dependencies | Exact pins. New: `viem` (the monorepo's 2.58.4), `@closari/core` (workspace), `@types/react`, `@types/react-dom`, `@playwright/test`. `apps/site` joins `STRICT_WORKSPACES`, so every site dependency is recorded in `DEPENDENCIES.lock` | Backend §10 |
| B34 | Unit tests | `bun test apps/site/test/unit`, covering the `src/live` modules with no DOM. React views are covered by the Playwright smoke | controller default |
| B35 | E2E | Playwright against anvil (DeployLocal, Permit2 code placed), a stub API that follows M5a §8 and reads the chain, and `vite preview` of a live build. A test wallet shim announces itself through EIP-6963 and forwards to anvil's unlocked accounts. Local runs use the system Chrome; CI installs Chromium | controller default |
| B36 | Ports | anvil 18701, stub API 18702, preview 18703, dev 18704. All are on loopback and inside the 18700–18749 block | Task |
| B37 | Labels | Live builds show the network in the header: "Local devnet · test tokens" on 31337, "Robinhood Chain" on 4663. P&L marks before final are labelled estimates. Paper surfaces keep their paper labels | AGENTS.md |
| B38 | Explorer | Transaction links only when `VITE_CLOSARI_EXPLORER_URL` is set; otherwise the hash is shown as text | controller default |
| B39 | No second fill after signing | Once the user has signed an order, the site never sends a separate direct `buy` for it. When the relay refuses or fails, the review dialog offers "Send this signed order from your wallet": the site encodes `buyWithAuthorization(intent, 0, deadline, v, r, s)` or `buyWithPermit2(intent, permit, signature)` itself, so the same single-use authorization can fill at most once whoever submits it. After the signed deadline passes, the user starts again from a fresh quote. The signed deadline must not exceed the deadline the site asked for (latest block time + 120 s) | controller default |
| B40 | Wallet list | The connect dialog shows a fixed list of popular wallets, in this order: Robinhood Wallet, MetaMask, Coinbase Wallet, Rabby, Trust Wallet, SafePal, OKX Wallet, Phantom (EVM), then "Other wallet (WalletConnect)". Each entry matches an EIP-6963 provider by `rdns` namespace: EIP-6963 requires the rdns to be a reverse domain the wallet controls, so an entry lists the reversed form of its official domains (for example `io.metamask`) and matches an announced rdns equal to it or under it (`io.metamask.flask` included); matched entries show "Detected" and come first. Detected wallets that are not on the list appear under "Other detected wallets". Entries that are not installed show an "Install" link to the wallet's official download page, plus a mobile deep link where the wallet publishes one. Names, `rdns` values and URLs live in one config file (`src/live/wallet/catalog.ts`). The WalletConnect entry appears only when a project id is configured and a WalletConnect source is present; in M5b it is always hidden (B16). Names only: a neutral generic icon, no third-party logos, no endorsement wording | user request via the parent session, 2026-12-20 |
| B41 | Relay refusals from M5a | The client knows `RELAY_OWNER_CONTRACT` (422: the owner address has code), `RELAY_GAS_LIMIT` (422: the estimate is above the relay's gas ceiling) and `RELAY_FEE_CAP` (503: the network fee is above the relayer's cap), each with a fixed sentence. Before building a signed order the site reads the owner's code; an address with code goes straight to the direct path, with nothing signed. At build time all three codes fall back to a direct send. After signing they follow B39, and `RELAY_FEE_CAP` also offers a retry later | M5a relay change relayed by the parent session, 2026-12-20 |
| B42 | Recovery pages | Two static pages in every build, paper and live: `/recovery` ("Keep access to your funds") and `/if-closari-stops` ("What happens if the Closari service stops"). They are linked from the footer and the status page and covered by the CSP and copy checks. `/recovery`: Closari never holds keys and has no recovery power, a lost key cannot be restored by Closari, plus factual backup advice (keep the recovery phrase offline, consider a second or hardware wallet). `/if-closari-stops`: positions and pool shares live in the contracts on Robinhood Chain. A table lists each exit with its contract, function, who may call it and when, every row checked against the contract source: market `claim(account)`, pool `withdrawInstant`, `requestWithdraw`, `processQueue` and `claimWithdrawal(receiver)`, staking `unstake`, and the oracle's permissionless settlement and void fallbacks after their windows. It points to a block explorer's contract page, and to the MCP server's RPC-only recovery mode only once that mode exists in M6. Statements describe what the contracts do; no promises | user request via the parent session, 2026-12-20 |
| B43 | Official social link | The project's X account `https://x.com/closari_rh` is kept in one place (`src/links.js`, `OFFICIAL_X`), shown as text "X · @closari_rh" with no logo in the footer and on the status page, opened with `target="_blank" rel="noopener noreferrer"`. It is a navigation only, so the CSP needs no change. It is the only real external host the site names besides the wallets' download pages (B40) | user request via the parent session, 2026-12-20 |

## 3. Layout

```
apps/site/
  security-headers.mjs     CSP and header builder (plain JS; used by vite.config, serve-preview, build output)
  vite.config.ts           Vite config: devnet env dir, header middleware, CSP meta, dist/security-headers.conf
  env/devnet/.env.devnet   loopback devnet values for the live build and the smoke test
  tsconfig.json
  src/
    live/                  TypeScript, no React, unit tested
      config.ts            env → SiteConfig | { mode: "paper", missing: [...] }
      chains.ts            chain parameters for 4663 and 31337
      format.ts            USDG (6 dp), shares, WAD → ¢, price8 → $, bps → %, block times in ET
      api/types.ts         M5a §8 response and request types, error codes
      api/client.ts        fetch wrapper: envelope, ApiError, timeouts, abort
      api/stream.ts        WebSocket client (B22)
      chain/client.ts      viem public client on the configured RPC
      chain/discover.ts    contract discovery (B18) and market check (B19)
      wallet/discovery.ts  EIP-6963 store
      wallet/session.ts    connect, reconnect, chain switch, account and chain events
      markets.ts           API market → view model (labels, question, strike, edges, level, share equivalent)
      geo.ts               policy: which actions a geo result allows (B20)
      tx/order.ts          order bounds (B13), shares to base units, deadline
      tx/guard.ts          typed-data and quote checks (§6.4)
      tx/send.ts           simulate, estimate × margin, send, wait, decode reverts
      tx/flows.ts          buy, sell, claim, pool, staking, builder claim
      proof.ts             wrapper on core verifyBundle, level wording (§7.2)
    app/                   TSX views
      LiveApp.tsx          provider: config, API, stream, wallet, geo, status; lazy entry
      WalletButton.tsx, ConnectDialog.tsx, NetworkGuard.tsx, GeoBanner.tsx, TxTracker.tsx
      LiveDesk.tsx, LiveTicket.tsx, LiveChart.tsx, LiveLedger.tsx
      Portfolio.tsx, Pool.tsx, Staking.tsx, Settlements.tsx, Settlement.tsx, Status.tsx, Stats.tsx
      app.css
  test/
    unit/                  bun test
    e2e/                   Playwright: harness, stub API, wallet shim, smoke spec, config
```

## 4. Routes and navigation

| Route | View | Mode |
|---|---|---|
| `/terminal/<ticker>` | `LiveDesk` in live mode, the paper `Desk` in paper mode | both |
| `/paper/<ticker>` | Paper `Desk` | live builds |
| `/portfolio` | Positions, claims, P&L, LP holding, builder rebates | live |
| `/pool` | House pool: figures, deposit, withdrawals, owed payouts | live |
| `/staking` | Stake, unstake, tier, API keys | live |
| `/settlements` | Recent token-days from `/v1/status`, with a date and ticker picker | live |
| `/settlements/<ticker>/<date>` | One proof bundle and its in-browser check | live |
| `/status` | Indexer, alerts, settlement summary, USDG mode, relay and geofence state | live |
| `/stats` | Kill metrics and safety stops by trading day | live |

- These are "desk" routes: they use the light-default desk theme. The theme script in `index.html` matches all of
  them.
- In live builds, the desk header adds an app navigation row (Terminal, Portfolio, Pool, Staking, Settlements,
  Status, Stats), the network label (B37) and the wallet button.
- A live route opened in a paper build shows the existing "Page unavailable" view.

## 5. Wallet

### 5.1 Discovery and connection

- `wallet/discovery.ts` keeps a list of `{info: {uuid, name, icon, rdns}, provider}` from `eip6963:announceProvider`.
  It dispatches `eip6963:requestProvider` on start. Duplicate `uuid`s replace earlier entries.
- Wallet icons are data URIs announced by the wallet. They are rendered only as `<img src>` when they start with
  `data:image/`, never as HTML.
- `connect(rdns)`: `eth_requestAccounts`, then `eth_chainId`. The session exposes `{status, account, chainId,
  walletName}`, and a viem `WalletClient` over `custom(provider)` with the configured chain.
- Events: `accountsChanged` (an empty list disconnects), `chainChanged`, `disconnect`. On any change, pending quotes
  are dropped and account data is refetched.
- "Disconnect" forgets the stored `rdns`. Wallets have no standard revoke, so the dialog says the wallet may still
  list the site as connected.

### 5.2 Network guard

`NetworkGuard` wraps every write control. On the wrong chain it replaces the action with "Switch to <network>"
(B17). Reads never need a wallet.

## 6. Trading

### 6.1 Terminal data

- Market list: `GET /v1/markets?state=TRADING`, then the earliest day in it whole (B23), refreshed on `markets:<date>`
  stream messages. A list row that is final replaces a market view read while the market traded.
- Market view: `GET /v1/markets/:address` for config, live prices and state, `haltTs`, the rule in plain words and
  the share-price equivalents.
- Chart: `GET /v1/markets/:address/history?interval=` with the existing 1H, 3H and session buttons mapped to `1m`
  over 60 and 180 minutes and `5m` over the session. An empty history says "No trades yet". The chart is not
  labelled illustrative in live mode.
- Ticket quote: `GET /v1/markets/:address/quote?outcome=&shares=&side=&account=`, debounced 300 ms and refreshed on
  each `prices` message for that market. The ticket shows the quote block and `rampActive`.
- Positions and activity tabs: `GET /v1/accounts/:account` and `GET /v1/markets/:address/trades`.

### 6.2 Buy (B10)

1. **Gate.** Wallet connected, right chain, geo allows buys (B20), market trading and before `haltTs`.
2. **Review.** A dialog shows the quote: average price, price after (labelled as computed off-chain), fee, total,
   payout if correct and the void rule.
3. **On-chain re-quote.** `quoteBuy(outcome, shares, account)` through the configured RPC. If `gross + fee`
   exceeds `maxTotal`, the site stops and shows the new quote.
4. **Build.** `POST /v1/trades/build {market, owner, outcome, side: "buy", shares, maxTotal, deadline, builder,
   mode: "auto"}`.
5. **Signed path**, when the mode is `eip3009` or `permit2` and relay is enabled and not paused:
   - For Permit2, if the USDG allowance to Permit2 is below `maxTotal`, an exact approval is sent first (B12).
   - The typed data is checked (§6.4), then signed with `signTypedData`.
   - `POST /v1/trades/relay {intentId, signature}` returns `{relayId, txHash}`.
   - The site waits for the receipt on its own RPC.
6. **Direct path**, used otherwise, including when the build answers `RELAY_DISABLED`, `RELAY_ACCOUNT_CAP`,
   `RELAY_GLOBAL_CAP` or `USDG_MODE_CHANGED`, or mode `direct`:
   - an exact approval to the market if the allowance is short;
   - then `buy(outcome, shares, maxTotal, deadline, builder)`, simulated, estimated and sent with the margin.

   When the relay refuses or fails an order the user has already signed, the buy stops there (B39). The review
   dialog shows the refusal and offers to send the same signed order from the user's wallet until its deadline.
   The authorization is single-use, so at most one fill can happen.
7. **Result.** The tracker shows sent, confirmed in block N, or reverted with the decoded error name. Account data
   and quotes refetch.

### 6.3 Sell (B11)

Gate (wallet, chain, trading, before halt, shares held), review, then an on-chain re-quote with `quoteSell`, then
`minNet` (B13). `sell` is sent directly with the margin. The geofence never blocks a sell.

### 6.4 Checks before signing or sending (B7)

`tx/guard.ts`, unit tested case by case. Each failed check refuses the action and names the failure.

- **Market:** `factory.isMarket(market)` is true (B19).
- **Quote:** the on-chain quote is within the order's bound (§6.2 step 3).
- **Intent:** `intent.market`, `owner`, `outcome` and `shares` equal the order. `maxTotal` is at most the bound the
  user accepted. `deadline` is at most `haltTs`. `builder` equals the configured builder (B14).
- **EIP-3009:** `primaryType` is `ReceiveWithAuthorization`. `hashDomain(domain)` equals `USDG.DOMAIN_SEPARATOR()`
  read on chain, and the domain's `chainId` and `verifyingContract` are the configured chain and the discovered
  USDG. `from` is the owner, `to` the market, `value` equals `intent.maxTotal`, `validAfter` is 0, and `validBefore`
  equals `intent.deadline`. `nonce` equals the intent hash computed locally with the market's formula.
- **Permit2:** `primaryType` is `PermitWitnessTransferFrom`. The domain is Permit2's (`name: "Permit2"`, the chain,
  the discovered `PERMIT2`). `permitted.token` is USDG, `permitted.amount` equals `maxTotal`, `spender` is the
  market, and `deadline` equals `intent.deadline`. The witness equals the intent, and the witness type matches the
  market's `WITNESS_TYPE_STRING()` read on chain.
- **Relay receipt:** the receipt's `to` is the market, its status is success, it holds the market's `Trade` log for
  the owner, and for EIP-3009 `authorizationState(owner, intentId)` reads true at the receipt block. Otherwise the
  buy is not shown as filled.
- **Deadline:** `intent.deadline` is at most the deadline the site requested.

### 6.5 Sending (B8, B9)

`tx/send.ts`:

- `simulateContract` from the account on the configured RPC. A revert is decoded against the union of the core ABIs'
  errors and shown by name with a fixed sentence per known error (`Halted`, `Slippage`, `AwaitingOpen`,
  `CorporateActionVisible`, `LateHourCap`, `PriceOutOfBounds`, `DepositsFrozen`, `InsufficientFreeCash`,
  `InsufficientStake` and so on). Unknown errors show their selector.
- `estimateContractGas` × (10,000 + 2,500) / 10,000, rounded up, passed as `gas`.
- `writeContract` through the wallet client, then `waitForTransactionReceipt` on the configured RPC.
- Wallet rejection (EIP-1193 code 4001) is shown as "Cancelled in the wallet", never as an error.

## 7. Settlement page

> Superseded by the Chainlink settlement design (`2026-12-21-closari-chainlink-settlement-design.md`), §11.8.

### 7.1 Content

`GET /v1/settlements/:ticker/:date` gives the bundle (M5a §6.6). The page shows:

- the close: tier, price in token terms and the share-price equivalent (display only), confidence, publish time,
  final kind and transaction;
- each submission with its source (`calldata`, `trace` or `unavailable`);
- the Chainlink cross-check: available, fresh, difference in bps, or "stale: Pyth alone governs" (Overview §5);
- the open for UP/DOWN markets;
- every market with its kind, edges, state, winner or void reason, the void prices, and the server's recompute
  result;
- the server's verification level and checks.

A "Check in this browser" button runs `proof.verifyBundle(bundle)` from `@closari/core` and shows the browser's
level, every named check with pass or fail, the notes and the recompute result. When the server and the browser
disagree, the page says so first.

### 7.2 Level wording (B25)

| Level | Sentence shown |
|---|---|
| 0 | "Not verified. The price update bytes are not in this bundle, so only the event fields were compared." |
| 1 | "Decoded and matched. The update was decoded and its feed, price, confidence and publish time match the on-chain record. This format carries no signature, so nothing here shows who published the price." |
| 2 | "Decoded, matched and Merkle-checked. The price message is included under the root in a Wormhole message from Pyth's data source. The guardian signatures were not checked, because this guardian set is not in the site's pinned list." |
| 3 | "Decoded, matched, Merkle-checked and signed. The Wormhole message carries a quorum of valid signatures from the guardian set pinned in this site's code." |

Below every level: "This check runs on the bundle the API served and the guardian sets shipped with this site. It
does not read the chain, so it cannot show that these transactions were mined. Use the transaction links for that."
The recompute line reads "Outcome recomputed from the price: matches the on-chain result" or "differs from the
on-chain result". Corporate-action and oracle-pause voids are noted as "taken from the chain, not recomputed".

## 8. Portfolio, pool and staking

### 8.1 Portfolio

`GET /v1/accounts/:account` (positions, claimable, P&L, staking summary, LP balance at both NAVs, `owedWithdrawal`,
queued requests, relays used today) and `GET /v1/positions/:account`.

- **Positions:** each market's outcome, shares, mark (labelled "estimate" before final), state and `haltTs`.
- **Claims:**
  - per market, the live `claimable` and a "Claim" action that sends `claim(account)`;
  - "Claim all" sends them one by one;
  - before each send, `claimable(account)` is read on chain and markets with zero are skipped;
  - deferred claims say the USDG transfer was refused, for example a frozen wallet, and can be retried.
- **P&L:** paid, received, claimed and the result at final, under the heading "Activity totals (analytics, not used
  for payouts)".
- **Builder rebates**, shown when `GET /v1/builders/:account` has accruals: per-market amounts and a claim that sends
  `claimBuilder(builder, markets)`, encoded by the site.

### 8.2 Pool

`GET /v1/pool`, plus the connected account's LP data from `/v1/accounts/:account`.

- **Figures:** free cash, reserved, both NAVs and NAV per share at each, limits (max budget, max reserved, exit fee),
  queue head, length and estimate, and the deposit freeze time when one is set.
- **Past changes** (B26): "Change in NAV per share (deposit basis), past 7 days: +0.41%", and the same for 30 days
  and since start, each marked "past change, not a forecast". Beside them, always: "Pool shares can fall. Each
  market can cost the pool up to its full budget."
- **Deposit:** amount input, preview shares, then exact approval and `deposit` with `minShares` (B27). Disabled when
  blocked by geo, or while deposits are frozen (with the freeze time).
- **Instant withdrawal:** shares input, preview assets at the instant NAV less the exit fee, then
  `withdrawInstant(shares, account, minAssets)`. `InsufficientFreeCash` is explained.
- **Queued withdrawal:** shares input, then `requestWithdraw(shares, account)`. It notes that the queue is filled
  after the day's markets settle, with no fee.
- **Owed payouts:** when `owedWithdrawal(account) > 0` (read on chain), a "Collect" action sends
  `claimWithdrawal(account)`. It notes that a refused transfer stays owed.

### 8.3 Staking

- **Reads (B29):** CLSR balance, `matureOf`, `pendingOf` (amount and the time its warm-up ends: `since + 7 days`),
  `discountBps`, and `tiers()` with the 10, 20 and 30% base-fee discounts.
- **Copy:** "Staked $CLSR gives a discount on the base fee only. It is never a share of fees, revenue or pool
  assets. Stake counts after a 7-day warm-up. Unstaking is instant and takes the warming stake first."
- **Stake:** exact approval, then `stake(amount)`. Disabled when blocked by geo (B20).
- **Unstake:** `unstake(amount)`, always available. A warning applies when the amount reaches into mature stake.
- **API access (B30):**
  - Create a key; it is shown once, with a copy button.
  - Link it to the connected account: the site signs `ClosariApiKey(bytes32 keyHash, address account, uint64
    issuedAt)` under `{name: "Closari API", version: "1", chainId}` and posts it.
  - The page explains that the rate tier follows mature stake.

## 9. Status, stats, geofence and security

### 9.1 Status

`GET /v1/status`, refreshed every 15 s:

- indexer cursor, head, lag in blocks and seconds, last reconcile and last monitor run;
- open alerts (code, severity, since, count) and alerts resolved in the last 7 days;
- the settlement table for the last 5 trading days, linking to each settlement page;
- USDG mode and last probe; relay enabled, paused, and today's use against the caps; geofence mode;
- build ids.

Severity uses text and shape as well as colour.

### 9.2 Stats

`GET /v1/stats`: unique trading wallets, cumulative volume, active markets per day with the 7-day average, and the
safety-stop metrics, by trading day. Each threshold shows its date, then pass or miss once that date is reached.
`phase: "pre-launch"` shows a banner: "Pre-launch: counted from the first indexed block."

### 9.3 Geofence banner

Shown when the result blocks new positions:

> "New positions are not available from your region (<code>). You can still sell, claim, withdraw from the pool and
> unstake."

A link opens the list (from `@closari/core`) and the plain statement: "This is a mitigation, not a defence. The
contracts can be called directly by anyone." When `/v1/geo` fails, the banner reads "Region check unavailable. New
positions are paused until it can be read."

### 9.4 Security headers (B31)

Produced by `security-headers.mjs` from the build config:

- `Content-Security-Policy`:
  - `default-src 'self'`
  - `script-src 'self' 'sha256-<theme script>'`
  - `style-src 'self'`
  - `img-src 'self' data:`
  - `font-src 'self'`
  - `connect-src 'self' <api origin> <api ws origin> <rpc origin>`
  - `frame-ancestors 'none'`
  - `base-uri 'self'`
  - `form-action 'self'`
  - `object-src 'none'`
  - `worker-src 'none'`
  - `upgrade-insecure-requests` (https origins only)
- `X-Content-Type-Options: nosniff`
- `X-Frame-Options: DENY`
- `Referrer-Policy: no-referrer`
- `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()`
- `Cross-Origin-Opener-Policy: same-origin`
- `Cross-Origin-Resource-Policy: same-origin`
- `Strict-Transport-Security` in the nginx file only, where TLS is terminated.

Where the headers apply:

- A `<meta http-equiv="Content-Security-Policy">` with the same policy, minus `frame-ancestors`, is injected into the
  built `index.html` as a second layer.
- Paper builds get the same policy with `connect-src 'self'`.
- The dev server sends no CSP, because Vite's dev client needs inline styles. The preview server and
  `serve-preview.mjs` send the full set.

### 9.5 Rendering rules

- No `dangerouslySetInnerHTML`.
- Every API string is rendered as text.
- Addresses are shown in their checksummed form.
- External links use `rel="noopener noreferrer"`.

## 10. Testing

### 10.1 Unit (`bun test apps/site/test/unit`)

| Module | Tests |
|---|---|
| config | Each required value missing or invalid gives paper mode with the reason; chain ids other than 4663 and 31337 refused; URLs must be http(s); addresses checksummed |
| format | USDG, shares, WAD to ¢, price8, bps, ET times, rounding at the edges |
| api client | Envelope unwrapped; every §8.7 code mapped to `ApiError` with status; timeouts and aborts; query encoding; no credentials sent |
| stream | Subscribe, resubscribe after reconnect, backoff schedule, heartbeat watchdog, `reorg` callback, unsubscribe on dispose (fake WebSocket) |
| wallet discovery | Announce and request events; duplicate uuid replaced; legacy fallback only when nothing announces; icon filter |
| session | Connect, reconnect without prompt, chain switch with the 4902 add path, account and chain events, rejection 4001 |
| markets | API market to view model for ABOVE, RANGE and UPDOWN; level mapping; questions and labels; share equivalent |
| geo | Each action allowed or refused for blocked, open and unreadable results |
| order | `maxTotal` and `minNet` rounding; deadline capped at `haltTs − 1`; slippage bounds; shares to base units |
| guard | Every field of §6.4 tampered one at a time fails with its named check; a good EIP-3009 and a good Permit2 payload pass; the intent hash equals the contract's (vector from `forge` or computed with the same encoding) |
| send | Margin applied and rounded up; `GAS_MARGIN_BPS ≥ 2000`; revert names decoded; 4001 mapped to cancelled |
| proof | Level sentences for 0 to 3 contain no banned or overstating word; wrapper output for the core fixture bundles |
| security headers | Policy strings for paper and live configs; hash of the theme script matches `index.html`; nginx lines |
| copy check | Finds banned words in strings, templates and JSX text; ignores identifiers, comments and keywords |

### 10.2 Playwright smoke (`bun run site:e2e`)

- **Stack:**
  - anvil on 18701 with `DeployLocal` and Permit2 code placed;
  - a listed day set up by the harness at a fixed timestamp;
  - USDG and CLSR funded to the test account;
  - the stub API on 18702;
  - `vite build` with the live env, served by `vite preview` on 18703.
- **Stub API.** It implements the M5a §8 routes the site calls, with the envelope and error codes. Data is read from
  anvil: markets, quotes by `eth_call`, positions, pool, staking and claimables. Build returns EIP-3009 typed data per
  §8.4. Relay sends `buyWithAuthorization` from a separate anvil account with no role. `/v1/settlements` serves a
  bundle built by the core proof test fixture. `/v1/status`, `/v1/stats` and `/v1/geo` come from fixtures, and a
  loopback control route switches geo blocking and relay on or off.
- **Wallet shim.** Injected with `addInitScript`. It announces "Test wallet" through EIP-6963 and forwards every
  request to anvil through a function exposed by Playwright. The key never enters the page; anvil's unlocked account
  signs.
- **Scenarios:**
  1. Paper build: home and paper terminal render with no network request.
  2. Live build: connect the wallet, switch chain, and see live prices on the terminal.
  3. Buy through relay; the position appears in the portfolio.
  4. With relay off, buy directly (approval, then buy).
  5. Sell part of the position.
  6. Geo blocked: buy, deposit and stake are disabled; sell stays enabled.
  7. Pool deposit, then a queued withdrawal request.
  8. Stake, then unstake.
  9. Guardian-voided market: claim from the portfolio, and the claimable goes to zero.
  10. Settlement page: the browser check shows the level and its sentence.
  11. Status and stats render.
  12. The CSP header is present on the preview and no CSP violation is logged.
- **Browsers.** Local runs use `channel: "chrome"`. CI runs a `site-e2e` job with Foundry v1.8.1 and Playwright's
  Chromium, with actions pinned by SHA.

### 10.3 Checks

- `bun run checks` adds `check-site-copy.ts` (B32).
- `bun run site:build` must pass in paper mode and in live mode with the devnet example env.
- The existing `site:check` and the verification scripts keep passing in paper mode.

## 11. Root scripts and CI

- `typecheck` adds `bun run --cwd apps/site typecheck`.
- `test:ts` adds `apps/site/test/unit`.
- `lint` adds `apps/site/src/live apps/site/src/app apps/site/test`. Biome's includes gain these paths only; the
  existing JSX is left to its current formatting.
- New: `site:e2e` (Playwright smoke).
- New `site:build:live` builds with `apps/site/env/devnet/.env.devnet`, which holds only loopback devnet values and
  the deterministic DeployLocal factory address.
- CI:
  - the `site` job adds a live build;
  - the new `site-e2e` job runs the smoke;
  - the `ci` job's typecheck, unit tests and checks cover the site.

## 12. Risks and open team items

- **M5a not landed.** The types and the stub follow the M5a spec. Any drift shows up when M5a merges, and §13 swaps
  the stub for the real API.
- **WalletConnect project id** (B16), a team item.
- **Builder address** for the site's own builder code (B14), a team item. The default sends the builder share to the
  pool.
- **Domains and RPC.** The production API origin, the 4663 RPC and the explorer are deploy-time config. None is
  committed.
- **Geofence source and legal review.** These are M5a §14 team items. The site only reflects `/v1/geo`.
- **No real Pyth fixture yet.** In-browser level 2 and 3 checks are exercised on the synthetic accumulator until the
  M5a release-gate fixture exists.
- **Wallet coverage.** The smoke uses a shim. Manual checks with real extension wallets on the devnet are a
  pre-launch task.
- **CSP and wallets.** Extensions inject through their own worlds, so the CSP does not block them. If a wallet
  breaks, the CSP must not be loosened without a review.

## 13. Follow-ups after M5a lands

1. Merge `m5a` into this branch. Replace `src/live/api/types.ts` with types derived from the exported `AppRouter`,
   as a type-only import, and fix any drift.
2. Switch the Playwright smoke from the stub API to the real indexer and API, on the M5a services e2e harness. Keep
   the stub for the unit-level fake.
3. Share one banned-word list between `check-api-copy.ts` and `check-site-copy.ts`.

Items 1 and 2 are done: the site's wire types derive from `AppRouter` (type-only), and `bun run site:e2e:real` runs
the smoke against the M5a indexer and API (`apps/site/test/e2e/README.md`). The stub-based `site:e2e` stays the CI
path.

## 14. Out of scope

- WalletConnect and any other non-injected wallet (B16).
- Relayed deposits or claims, which M5a does not offer.
- Server code (`apps/api`, `apps/indexer`) and any contract or interface change.
- Deploying the live site anywhere. A code change never authorises publication, real transactions or a deploy
  (AGENTS.md).
- Mainnet configuration values (team items, §12).

## 15. Definition of done

1. Live mode works end to end on the local devnet against the stub API: wallet, terminal, buy (relay and direct),
   sell, portfolio and claims, pool, staking, settlement check, status and stats.
2. A paper build is unchanged in behaviour and passes the existing site checks.
3. Unit tests, typecheck, lint, `bun run checks` (with the site copy check) and the Playwright smoke pass locally.
4. The CI jobs are defined.
5. The CSP and security headers are served by the preview and documented in the nginx file.
6. No secret, real host, IP, domain, personal or account name, or machine path is committed.
7. The branch is pushed and the parent session merges it after M5a.

## 16. Change log

### 2026-12-25: the site without a staking contract

- **What.** `Contracts.clsr` (`src/live/chain/discover.ts`) is `Address | null`. It is null exactly when the staking address
  that the factory stores has no code (`eth_getCode` answers empty). `Contracts.staking` stays an address.
- **Why.** On mainnet the factory stores the address at which the staking contract will be created, and nothing is there until
  $CLSR exists. `token()` on it answers nothing, so discovery failed, and with it every purchase, sale, claim and pool action.
- **Rules.** A read that fails is an error and is tried again, as before. It never means that there is no staking. Without
  staking the staking page says that it is not open yet and offers no action, and the stake and unstake flows refuse before
  the wallet: a call to an address without code would succeed and do nothing. When staking appears, a reload of the page finds it.
- **Affected.** The site only. No contract interface and no answer of the API changes.

### 2026-12-25: the pool's exits wait for the account's own last transaction

- **What.** After a transaction of the account, the withdrawal forms take its pool shares only from a read as new as that
  transaction. Until then they say "Reading your pool shares…" and offer no "All".
- **Why.** When the RPC refused a read after a queued withdrawal, the page went on showing the old number, and "All" asked for
  more shares than were left. The simulation refused it before the wallet opened. The terminal's sales already wait like this.
- **Affected.** `src/app/Pool.tsx` only.

### 2026-12-25: the live site says what the launch lists

- **What.** `SITE` (`src/live/env.ts`) says whether a build is the paper demo, the test network's site or the one on Robinhood
  Chain. The market index, the menu's count, the settlement form and three answers of the FAQ follow it; the launch's
  stocks, limits and fee plan are in `launch` (`src/markets.js`), which a test compares with the launch manifest.
- **Why.** The live site counted twelve stocks and 84 markets a day, which are the paper desk's, called itself a paper
  terminal in the FAQ, and showed the pool's limits of an earlier plan.
- **Rule.** On the live site a sentence that names another stock than the launch's, or a range market, says that it is about
  the paper desk or that the launch has none.
- **Affected.** The site and two lines of the README. No contract, no contract interface and no answer of the API changes.

### 2026-12-25: the live site's pages on privacy and risks

- **What.** `/docs/privacy` and `/docs/terms` of a live build have texts of their own (`src/privacy-terms.js`): what the API
  stores and for how long, what is only held in memory, the backups, what stays in the browser and what others see; and what a
  visitor can lose, what the team can do and where the site is closed. The paper build keeps its own two pages.
- **Why.** The live site showed the paper demo's pages, which said that no signature and no account detail is collected.
- **Rule.** `test/unit/privacy-terms.test.ts` compares the pages with the database's schema, the retention in the API, the
  backup scripts, the storage keys and the block list. When it fails, the page is written again, not the test.
- **Not known from the code.** Whether the web server logs requests, and for how long: that is set on the host. The page says
  that it can.

### 2026-12-25: the mainnet is Base, the coin is USDC

- **What.** The mainnet's build is for chain 8453 and pays in USDC. `packages/core/src/chain.ts` (`@closari/core/chain`) holds
  the chain, the coin and the launch's stocks with their tokens and feeds; the site has no other list of them. The explorer is
  basescan.org unless the build names another one. A build for 4663 becomes a paper build. The front page names the chain in
  words, as a plan in every build but the mainnet's; the kiosk in `edition/settlement-hall.webp` reads USDC.
- **Why.** The mainnet changed before anything was deployed on the old one.
- **Texts.** A price is the token's, not the share's (`settlement.TOKEN_PRICE`). Who issues the stock tokens, and that Closari only
  reads their price and multiplier. USDC can be paused as well as frozen. Figures from the old chain's prices say "another chain".
  The wallet shows an estimate of the network fee: Base adds a fee for Ethereum's data that a gas limit does not cover.
- **Rule.** `test/unit/base.test.tsx` and `verification/bundle-check.mjs --mainnet` find the old names on a page, in a string or in a
  file of the build. Two identifiers are let through, because the contracts and the API still use them: the getter `USDG()` and the
  code `USDG_MODE_CHANGED`.
- **The reader contract.** The contracts call Closari's own view contract of a stock "the token". Pages show Coinbase's token as the
  token and name the view as Closari's reader, with both addresses (`LAUNCH_STOCKS[].view`, empty until it is on the chain).
- **Two nodes.** `VITE_CLOSARI_RPC_FALLBACK_URL` is asked when the first node gives no answer; both are in the policy and named on the
  privacy page. The browser asks for no logs.
- **Smart wallets.** USDC asks an account with code for its signature by ERC-1271, so such an account buys with a normal
  transaction, and the review says why.
