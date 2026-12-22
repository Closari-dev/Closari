# Closari M4: keeper, Hermes client and the settlement fixes, design

Date: 2026-12-18. Status: approved 2026-12-18; implemented on branch m4. Builds on the M1, M2, M3 and M7 designs (`2026-11-21-closari-monorepo-m1-design.md`, `2026-11-21-closari-m2-lmsr-market-design.md`, `2026-11-22-closari-m3-settlement-design.md`, `2026-12-18-closari-m7-pool-router-token-design.md`). The M1 spec's "Cross-milestone obligations" and "Interface change log" stay binding. Sources: Backend §4.1 (keeper), §4.2 (Hermes fetcher), §6 F1, F4 and F5 (listing, open, bell), §7 T4 (keeper failure), the M3 final review's deferred items, and M1 open decisions (b) and (c).

## 1. Goal and scope

M4 makes the daily cycle run without a human:

- `@closari/keeper` (`apps/keeper`): a Bun service that drives every permissionless step of a trading day in the order the contracts assume, pushes payouts that would otherwise wait, and raises alerts;
- `@closari/hermes` (`apps/hermes`): a client for Pyth's Hermes service that returns the update for a settlement tier;
- three `SettlementOracle` fixes deferred from the M3 final review;
- files to run the keeper against the devnet (not installed by M4).

**No interface changes.** `ILMSRMarket`, `IMarketFactory`, `ISettlementOracle`, `IHousePool` and `IFeeRouter` keep their signatures. No market, factory, pool or router code changes.

**Out of scope:** the indexer, the public API, the status page and the wallet site (M5), the MCP server (M6), the calendar and corporate-action service (`@closari/calendar`), mainnet deployment, the second static analyser and the external review (M8), installing the keeper on any server, and builder-rebate claims (builders claim their own).

## 2. Decisions taken

> Superseded by the Chainlink settlement design (`2026-12-21-closari-chainlink-settlement-design.md`): the price-source rows "Price sources", "Mock updates (planning)", "Mock Chainlink rounds (planning)" and "Hermes key header (planning)".

| Topic | Decision |
|---|---|
| Reverting Chainlink proxy (M3 deferred) | Pyth alone governs. A reverting `latestRoundData()` makes the cross-check unavailable, as a stale round already does. A gas-stipend guard stops a caller from starving the call to dodge the check (§3.1). Decided 2026-12-18 |
| Batch bounty (M3 deferred) | Paid to the `settleMarkets` call after which no market of the token-day is still `Trading` (§3.2). Decided 2026-12-18 |
| Open bounty on a guardian-voided UPDOWN (M3 deferred) | Credited only while the UPDOWN market is still `Trading` (§3.3) |
| `pullFees` emits no event (M3 deferred) | Closed as covered: the only caller, `FeeRouter.distribute`, emits `Distributed(market, total, …)` in the same transaction. Indexers read `Distributed`. No `ILMSRMarket` change and no market bytecode spent. Decided 2026-12-18 |
| Early-close days (M1 open decision c) | The keeper does not list a day whose session is shorter than 6 h 30 min unless `LIST_EARLY_CLOSE=true` (Backend §4.3: no listing until the 13:00 feed behaviour has been seen live). Anyone else can still list; the guardian's `setSkip` stays the on-chain block. Decided 2026-12-18 |
| Keeper shape | A reconciling loop: each tick reads chain state, a pure planner returns the due actions, an executor sends them one at a time. No database, no Redis: this supersedes the BullMQ worker set in Backend §4.1 for M4. A restart or missed tick catches up, because the contracts refuse every repeat. Decided 2026-12-18 |
| Time | The keeper's clock is the latest block's timestamp, never the wall clock, so it agrees with the contracts and anvil time jumps drive the tests |
| Hot spare (Backend §4.1) | The same keeper with its own key and `ACTION_DELAY_SECONDS=20`: it plans an action only once it has been due, and plannable in its own snapshots, for that long (`now ≥ max(due, firstSeen) + delay`), so it acts only when the primary has not. The delay is served once per action: a wait after a failed try does not start it again. Counting from the first plannable tick matters for state-gated steps (a listing is due at the previous close, a sweep at the close's finality). Duplicate submissions are harmless; a receipt that reverted because the other keeper landed first is re-simulated and, on a benign error, logged as skipped without an alert |
| Optional pushes | All three: deferred LP payouts (`claimWithdrawal`), the treasury share (`claimTreasury`) and trader claims (`claimMany`), plus the keeper's own `claimBounty`. Decided 2026-12-18 |
| Trader discovery | From `Trade` and `ClaimDeferred` logs; the M5 indexer may replace it later |
| Listing order (M1 open decision b) | Settle, distribute, sweep (untraded first, traded last), `processQueue`, then `listDay`. The keeper waits for that pipeline at most until the previous close plus 2.5 h (Backend §6 F1), so one stuck step cannot block every listing (§5.6) |
| Price sources | Hermes for real feeds; on anvil the deployed `MockPyth` builds updates (`createPriceFeedUpdateData` through `eth_call`). The Hermes key is optional in code; a live Hermes test runs only when `HERMES_URL` is set |
| Batching | Reads use viem's batched JSON-RPC transport, which works on anvil (no Multicall3 there) and on 4663 |
| Alerts | JSON-line logs always; alert-class events are also POSTed to `ALERT_WEBHOOK_URL` when set (§6.2) |
| Devnet run | M4 adds a generic service unit, an env template and a runbook section. Installing it is a separate step approved by the user after the merge. Decided 2026-12-18 |
| M1 open decision (e) | Applies to the OVH Docker stack, not to the shared host the devnet runs on; carried to M8 |
| Mock updates (planning) | Encoded locally in the `MockPyth` layout; prices move ±2% from the day's `refPrice8`; `MOCK_DEFAULT_PRICE8` replaces `MOCK_BASE_PRICES` |
| Mock Chainlink rounds (planning) | In mock mode the keeper posts a round to `MockAggregator` before `submitClose` when none at or before the bell is fresh (the devnet aggregator has none, and the oracle would revert `BadRound`) |
| Local tokens (planning) | `DeployLocal` reads `CLOSARI_LOCAL_TOKENS` on chain 31337 |
| Sweep holding (planning) | A market needing no distribution may be swept; a tick that sends a distribution holds every sweep to the next tick; a backed-off distribution holds only its own market |
| Hermes key header (planning) | `HERMES_API_KEY_HEADER`, default `Authorization: Bearer` (the header name is unconfirmed) |
| USDG pause (planning) | No keeper-known error name: such reverts are alerts, rate limited to once an hour per key |
| Late-trade alert (planning) | Covers trades seen after the keeper started |
| Hot spare pushes (implementation) | With ACTION_DELAY_SECONDS > 0 the spare sends no claimWithdrawal, claimMany or claimTreasury: it covers the time-critical oracle steps, settlement, distribution, sweeps, processQueue (since M8b: no day can be listed while a matured request waits), listing and its own claimBounty; the primary does the rest |
| Deferred-claim discovery (implementation) | `ClaimDeferred` logs count only for markets learned from the factory's `DayListed` logs since `START_BLOCK`; this equals a `factory.isMarket` check when `START_BLOCK` is at or before the factory deploy |
| Claim backoff (implementation) | A trader claim refused again backs off that account (`claim:<market>:<account>`), not the claimMany batch; a queue payout refused inside processQueue does not hold the queue, the receiver is retried through claimWithdrawal |

## 3. SettlementOracle changes

### 3.1 Chainlink revert

> Superseded by the Chainlink settlement design (`2026-12-21-closari-chainlink-settlement-design.md`): a reverting proxy now reverts `settleClose`; only the old-phase next-round read keeps the stipend (§4.2).

- `_locate` calls `latestRoundData()` with a fixed stipend `CL_GAS` (a contract constant, sized in the plan from a measured proxy read with a wide margin).
- Before the call, `gasleft()` must cover `CL_GAS` plus the 1/64 that EIP-150 keeps back, plus a margin; otherwise `submitClose` reverts with a contract-level error `ClGasTooLow()` (not in `ISettlementOracle`, like the pool's `FeesFirst`). The stipend is therefore always forwarded in full.
- If the call then reverts, the cross-check is unavailable: `ok = false`, `fresh = false`, `CrossCheck` is emitted with round 0, and Pyth alone governs. Divergence never applies.
- Only `latestRoundData` is treated this way. Once it answers, the feed is live: a reverting `getRoundData(clRoundId)`, or a reverting first-round read on the `clRoundId == 0` path, still reverts `submitClose`, so a caller cannot dodge the check with a made-up round. `getRoundData(rid + 1)` keeps its existing `try`.
- The result is stored once at the first submission, as today. A feed that recovers later in the improvement window does not reopen the cross-check.

### 3.2 Batch bounty

`settleMarkets` keeps its loop. After it, if the call settled at least one market and the batch bounty is unpaid, it reads `state()` for every non-zero market of the day (at most 8) and credits `_batchBounty` to `msg.sender` only when none is still `Trading`. A partial call earns nothing; the call that finishes the day earns it once. Markets made final by the guardian count as not trading.

### 3.3 Open bounty

`_finalOpen` credits `_openBounty` only when the UPDOWN market's `state()` is `Trading`. `setOpenReference` keeps its own condition (trading and before the halt). `OpenFinal` is emitted either way, and the open stays usable by settlement.

### 3.4 Tests, size and docs

- Foundry tests: reverting proxy, Pyth governs and every kind resolves; too little gas for the stipend reverts `ClGasTooLow`; a bogus `clRoundId` on a live feed still reverts; partial batches earn nothing and the finishing call earns once; a guardian-voided market does not block the finishing bounty; no open bounty after a guardian void; the existing suites stay green.
- `SettlementOracle` stays under 24,576 B. Gas snapshot, coverage (≥ 95%) and Slither triage are updated.
- `security/triage.md` records the stipend rationale. The M1 spec marks open decision (c) decided and records the `pullFees` closure.

## 4. Keeper architecture

### 4.1 Packages

> Superseded by the Chainlink settlement design (`2026-12-21-closari-chainlink-settlement-design.md`): `@closari/hermes` is deleted.

| Package | Contents |
|---|---|
| `apps/hermes` → `@closari/hermes` | `fetchUpdateAt(feedId, ts)`: `GET {HERMES_URL}/v2/updates/price/{ts}?ids[]=…&encoding=hex&parsed=true` (the first update at or after `ts`, Backend §4.2), returning the update bytes and the parsed price, confidence, exponent, `publishTime` and `prevPublishTime`. `latestUpdate(feedId)`. `selectTier(feedId, anchor, side)` (§4.3). Optional API-key header. Typed errors for HTTP 401/403 (key problem), 404 (no data yet) and others. Library only; no process |
| `apps/keeper` → `@closari/keeper` | The service, in the units below |

Both packages follow the monorepo: Bun 1.4.2, TypeScript 5.9.3 strict, viem 2.58.4, exact pins, biome, and ABIs from `@closari/core`. `@closari/core`'s ABI generation adds the deployed contracts the keeper reads beyond the interfaces: `HousePool` (`marketInfo`), `FeeRouter` (`treasuryOwed`) and `SettlementOracle` (`pyth`). This is generated output, not an interface change.

### 4.2 Keeper units

| Unit | Responsibility |
|---|---|
| `config` | Reads and validates the environment (§7); secrets only from env |
| `chain` | viem public and wallet clients; from `FACTORY_ADDRESS` reads `calendar`, `allowList`, `pool`, `oracle`, `router`, and from the oracle `pyth` |
| `snapshot` | One batched read per tick into a plain object: block time, calendar sessions, listing flags, `DayInfo`, close and open results, per-market `state`, `feeEscrow`, pool `marketInfo` (live, traded), `tradedLiveMarkets`, `maturedQueuePending`, `reserved` and `navInstant`, `bountyOwed(keeper)`, `treasuryOwed`, owed withdrawals and trader claimables from discovery, the keeper's balance |
| `planner` | Pure: `plan(snapshot, config, memory) → Action[]` in execution order (§5). No I/O |
| `executor` | Builds calldata (fetching prices and Chainlink rounds when an action needs them), simulates, sends, waits for the receipt, classifies errors (§6) |
| `prices` | `PriceSource` interface with two adapters: Hermes (`@closari/hermes`) and MockPyth (§4.3) |
| `chainlink` | `findRound(feed, closeTs)`: the last round in the current phase with `updatedAt ≤ closeTs`, walking back from `latestRoundData`; 0 when the phase's first round is after the bell; 0 when the feed reverts, leaving the decision to the oracle (§3.1) |
| `discovery` | Incremental log scans in bounded block ranges from `START_BLOCK`: `DayListed` (listing blocks), `Trade` per market (trader accounts, and trades after the halt), `ClaimDeferred` by topic (filtered with `factory.isMarket`), `WithdrawDeferred` on the pool. Kept in memory; a restart rescans |
| `monitor` | Alert checks that send no transaction (§6.2) |
| `main` | The loop: snapshot, plan, execute, monitor, sleep `TICK_SECONDS`; JSON-line logs; clean shutdown on SIGINT/SIGTERM |

The planner's `memory` holds only retry backoffs and per-day flags such as "treasury claimed today"; losing it on restart is harmless.

### 4.3 Prices

> Superseded by the Chainlink settlement design (`2026-12-21-closari-chainlink-settlement-design.md`): the keeper finds the close round with `findCloseRound` (§11.1).

- **Tier windows** come from the oracle (M3 §9.3–§9.4): close A `[closeTs, closeTs]`, B `[closeTs − 5, closeTs]`, C `[closeTs − 60, closeTs]`; open A `[openTs, openTs]`, B `[openTs, openTs + 5]`, C `[openTs, openTs + 60]`.
- **Hermes:** for each tier from A down, fetch the first update at or after the window start and accept it only if `publishTime ≤` the window end and `prevPublishTime <` the window start (what `parsePriceFeedUpdatesUnique` enforces). The first tier that passes is used. A tier above a stored one is tried again on later ticks inside the improvement window (Backend §3.5: the rule holds only if someone submits the higher tier).
- **Listing reference:** the latest update, used only when `listDay` reverts `ReferenceUpdateRequired`.
- **MockPyth:** the keeper finds `MockPyth` behind the oracle's `MockPythUnique` (`inner()`) and builds an update with `publishTime` at the window anchor and `prevPublishTime = anchor − 1`, so it is tier A by default. Prices come from a per-token base price (config) with a deterministic walk seeded by token and timestamp, and a confidence of 5 bps. Tests can force tier B or C, or no price.
- The Pyth fee is `getUpdateFee(update)`, sent as `msg.value`.

## 5. Planner rules

Each tick covers, per token, the trading days whose close is within the last 5 trading days and the next listable day. A day whose markets are all swept and whose claims are done is remembered and skipped. Actions are emitted in this order, so an earlier step always runs before a later one in the same tick. Every action carries the time it became due; with `ACTION_DELAY_SECONDS > 0` (the hot spare) it is emitted only once `now ≥ due + delay`.

### 5.1 Open (UPDOWN only, while that market is `Trading`)

> Superseded by the Chainlink settlement design (`2026-12-21-closari-chainlink-settlement-design.md`): UP/DOWN markets and opens are removed (§5).

- `now ≥ openTs`, nothing stored, `now ≤ openTs + OPEN_WINDOW`: `recordOpen` with the best available tier.
- Tier B or C stored, inside the improvement window, a higher tier now available: `recordOpen` with it.
- Tier B or C stored, `now ≥ firstSubmitTs + IMPROVE_WINDOW`: `finalizeOpen`.
- Nothing stored, `now > openTs + OPEN_WINDOW`: `voidNoOpen`.

### 5.2 Close

> Superseded by the Chainlink settlement design (`2026-12-21-closari-chainlink-settlement-design.md`): one `settleClose` with a round hint, final at once (§11.1).

- `now ≥ closeTs`, nothing stored, `now ≤ closeTs + SETTLE_WINDOW`: `submitClose` with the best available tier and `findRound`'s round.
- Tier B or C stored, inside the improvement window, a higher tier available: `submitClose` with it.
- Tier B or C stored, window passed: `finalizeClose`.
- Nothing stored, `now > closeTs + SETTLE_WINDOW`: `voidExpired`.
- Close final and any market still `Trading`: `settleMarkets(token, dayId, 0, markets.length)`.

### 5.3 Distribute

`FeeRouter.distribute(market)` for every `Resolved` market with `feeEscrow > 0`, across all tokens and days.

### 5.4 Sweep

Only in a tick that planned no distribution. `sweep()` for every final market still live in the pool: untraded markets first, traded markets last.

### 5.5 Queue

`processQueue(MAX_QUEUE_ITEMS)` when `tradedLiveMarkets() == 0` and `maturedQueuePending()`, every tick until it is false. A sent `processQueue` with no `WithdrawProcessed` event (the head request needs more than the free cash, and the pool stops without reverting) backs off 10 min, doubling to 24 h. The backoff records the pool's `freeCash` and `queueHead` at the no-op, and the keeper drops it as soon as a snapshot shows more free cash (a sweep or a deposit) or a moved head, so a long wait never holds the queue, or the listing behind it, after cash frees up.

### 5.6 Listing

For each token, the next day D with a session, not listed, not skipped (`isSkipped`), listing not paused, the asset listed, `now ≥` the previous trading day's `closeTs`, `now < openTs(D) − 3,600` (`calendar.LISTING_ENDS_BEFORE_OPEN`; until 2026-12-22 `closeTs(D) − 4,200`; Chainlink settlement design C37), and not an early-close day unless allowed. `listDay` is planned when either:

- the tick planned nothing from §5.1–§5.5 for any day before D, or
- `now ≥ closeTs(D−1) + LIST_WAIT_SECONDS` (default 9,000, the 2.5 h of Backend §6 F1): it lists anyway and raises an alert naming the step still pending. The chain's own gates still protect the LPs: `maturedQueuePending`, and since 2026-12-22 `SweepsPending` while a traded market is unswept (Chainlink settlement design C34), so at the deadline the keeper can pass over untraded markets and unfinished days without trades only.

The first attempt sends an empty reference update; on `ReferenceUpdateRequired` the executor fetches the latest update and retries once in the same tick. The UPDOWN market is only listed before `openTs` (factory skip reason 5); the default wait ends at 18:30 ET, well before the next open.

### 5.7 Pushes

- `claimBounty(keeper)` when `bountyOwed(keeper) ≥ BOUNTY_CLAIM_MIN` (default 5 USDG).
- `claimTreasury()` at most once per UTC day when `treasuryOwed > 0` (Backend §4.1: the treasury share funds gas and Pyth fees).
- `claimWithdrawal(receiver)` for each discovered receiver with `owedWithdrawal > 0`.
- `claimMany(accounts)` in chunks of `CLAIM_CHUNK` (default 100) for each final market's traders with `claimable > 0`, when `CLAIM_TRADERS=true` (default true). Accounts from `ClaimDeferred` logs are retried for markets up to `CLAIM_MAX_AGE_DAYS` (default 90) old (Backend §12, item 4).
- A payout refused again (`WithdrawDeferred`, `PayoutDeferred`, `ClaimDeferred`) is retried with exponential backoff from 10 min up to 24 h per receiver or account.

## 6. Executor, errors and alerts

### 6.1 Executor

- One signer; transactions go out one at a time with a pending-nonce read; each waits for its receipt (`TX_TIMEOUT_SECONDS`). The gas limit is the estimate plus 20%; fees use viem's EIP-1559 defaults with `MAX_FEE_GWEI` as a cap.
- Every action is simulated first. Revert data is decoded against the union of all contract ABIs and classified:

| Class | Errors | Handling |
|---|---|---|
| Benign (state moved) | `AlreadyFinal`, `AlreadyListed`, `TooEarly`, `TierNotHigher`, `AlreadySwept`, `NotTrading`, `NotFinal` | Debug log; skip |
| Retry later | `NoMarketsOpened`, `QueuePending`, `SweepsPending`, `ReserveCapExceeded`, `QueueFirst`, a listing while the asset's feed cannot be read (`FeedUnreadable`), `FeesFirst`, `MarketsTrading`, `InsufficientFee`, `ReferenceUpdateRequired` (after the one retry), `TooLate`, `PreviousDayNotFinal`, RPC and network errors | Warn; backoff for that action |
| Alert | Anything else (a USDG pause, a revert with no decodable data, insufficient funds for gas), and a reverted receipt whose call does not now revert with a benign error | Alert with the action and decoded error |

- A failed action never stops the others in the tick.
- The gas used per action kind is logged, and the end-to-end test writes it to a gas report (§8).

### 6.2 Alerts (Backend §4.1)

> Superseded by the Chainlink settlement design (`2026-12-21-closari-chainlink-settlement-design.md`): the tier and Hermes alerts (§11.1).

- No tier A close by `closeTs + 60 s`.
- Any day void, with its reason; a `TIE_ZONE` share above 10% of a day's markets.
- A `Trade` in a block whose timestamp is at or after the market's `haltTs` (I7).
- Hermes errors, and any 401 or 403 (the key problem).
- The keeper's balance below `MIN_BALANCE_WEI` (critical since M8b, and below it the keeper only settles, distributes, sweeps and lists); a pending transaction older than 60 s.
- Pool `reserved` above `RESERVED_ALERT_BPS` (default 3,500) of `navInstant`.
- When `RPC_URL_2` is set: the two RPCs' heads 10 s or more apart for three ticks. From 30 s on the older one is not asked (M8b).
- On the wall clock (M8b): the newest block known is more than 2 minutes old; no tick has succeeded on a current block for 5 minutes.
- Calendar guard: today's and tomorrow's on-chain sessions differ from `@closari/core`'s NYSE table.
- A listing made at the wait deadline (§5.6), and any action in the alert class (§6.1).
- An action in the retry class that failed five times in a row (`action:<kind>:stuck`), until it succeeds or is no longer due.
- Three consecutive failed ticks (`tickFailed`). Logs and alerts carry viem's short message or the error's name, never the full message, which can hold the RPC or webhook URL.

Each alert is a JSON log line at level `error`, and is POSTed to `ALERT_WEBHOOK_URL` when set. A repeated alert is sent at most once per hour per key.

## 7. Configuration and running

> Changed in M8b (`apps/keeper/README.md` has the current behaviour): the second RPC is `RPC_URL_SECONDARY` and takes over when the primary does not answer; `START_BLOCK` and the second RPC are required on chain 4663; `MAX_QUEUE_ITEMS` is the most requests in one batch (150); a transaction without a receipt is replaced at its nonce.

> Superseded by the Chainlink settlement design (`2026-12-21-closari-chainlink-settlement-design.md`): the price variables `PRICE_SOURCE`, `HERMES_*` and `MOCK_DEFAULT_PRICE8` (replaced by `MOCK_ROUNDS`).

| Variable | Meaning |
|---|---|
| `RPC_URL`, `RPC_URL_2` | JSON-RPC endpoint; optional second endpoint for the head check |
| `KEEPER_PRIVATE_KEY` | Signer key; env only, never in a file in the repository |
| `FACTORY_ADDRESS` | Everything else is read from the factory and oracle |
| `TOKENS` | Optional comma list; default: every token in the allow-list's `AssetSet` logs, listed or not, so the days of a delisted token are finished; only a listed token gets a new day |
| `START_BLOCK` | First block for log scans (default 0) |
| `PRICE_SOURCE` | `hermes` or `mock` |
| `HERMES_URL`, `HERMES_API_KEY`, `HERMES_API_KEY_HEADER` | Hermes endpoint; the key is optional; the header defaults to `Authorization: Bearer` |
| `MOCK_DEFAULT_PRICE8` | For mock: the price when no listing reference exists (default 100 USDG in 8 decimals) |
| `ALERT_WEBHOOK_URL` | Optional alert sink |
| `ACTION_DELAY_SECONDS` | 0 for the primary, 20 for the hot spare |
| `TICK_SECONDS` (5), `LIST_WAIT_SECONDS` (9,000), `LIST_EARLY_CLOSE` (false), `MAX_QUEUE_ITEMS` (50), `CLAIM_TRADERS` (true), `CLAIM_CHUNK` (100), `CLAIM_MAX_AGE_DAYS` (90), `BOUNTY_CLAIM_MIN` (5e6), `LOG_CHUNK_BLOCKS` (10,000), `RPC_BATCH_SIZE` (100), `TX_TIMEOUT_SECONDS` (120), `MAX_FEE_GWEI`, `MIN_BALANCE_WEI`, `RESERVED_ALERT_BPS` (3,500) | Tuning |

- `bun run keeper` starts it from the repository root.
- `infra/shared-host/closari-keeper.service` (systemd, `Restart=always`, `EnvironmentFile=` outside the repository) and `infra/shared-host/keeper.env.example`, plus an `infra/README.md` section on running the keeper against the devnet with `PRICE_SOURCE=mock`. No server hosts, server addresses or keys are committed.
- The runbook gives the measured gas per day for 12 tokens (from the §8 gas report; `listDay` alone is about 5.6M per token).

## 8. Tests (M4 acceptance)

| Area | Tests |
|---|---|
| Oracle (Foundry) | §3.4 |
| Planner (unit) | Each rule in §5 on hand-built snapshots, at the edges of every window (`openTs`, `closeTs`, improvement, settle and open windows, `closeTs − 4,200`, the listing wait); the order distribute → sweep → queue → list; sweeps held while any distribution is due; untraded before traded; early-close skip and override; skipped, paused and already-listed days; no open actions for a non-trading UPDOWN; the spare's delay; pushes and backoff |
| Hermes (unit) | Tier selection on recorded responses: A present; A missing and B used; C only; uniqueness failure (`prevPublishTime` inside the window); nothing in any window; 401 raises the key alert; other HTTP errors |
| Chainlink (unit) | `findRound` against a fake aggregator: round at the bell, stale round, first round of the phase after the bell, phase boundary, reverting feed |
| Errors, alerts and config (unit) | Decoding and classification of every listed error; each alert check; alert rate limit; config validation |
| End to end (anvil) | A script starts `anvil --port 18599 --timestamp <fixed>` (port from `KEEPER_TEST_RPC_PORT`), runs `DeployLocal`, adds two more mock tokens through the timelock, and drives full days with block-time jumps and keeper ticks: opens recorded; trades by test accounts (one with a builder); closes submitted and final; settled; fees distributed; swept with untraded markets first; a queued withdrawal processed; the next day listed by the keeper for all three tokens; the keeper's bounty claimed; the treasury share claimed; every winner paid by `claimMany`; a frozen LP receiver deferred and then paid by `claimWithdrawal` after the unfreeze. Further scenarios: the tier B path with `finalizeClose`; no price, so `voidExpired`; the primary stopped at `closeTs + 30 s` and the spare finishing the day; a duplicate submission harmless; a missed day caught up after a restart; an early-close day not listed. The run writes the gas report, recorded in `security/triage.md` ("Gas (M4)") |
| Hermes live | Fetch a real update for a configured feed and second; skipped unless `HERMES_URL` is set |

CI: `bun run lint` and `bun run typecheck` cover `apps/keeper` and `apps/hermes`; the unit tests join `bun test`; a new `keeper` job (Bun, Foundry v1.8.1) builds the contracts and runs the end-to-end test.

## 9. Definition of done

1. The §3 oracle fixes are implemented and tested; coverage stays at 95% or more; Slither has no untriaged medium or high finding; the gas snapshot is updated.
2. `@closari/hermes` and `@closari/keeper` exist with the §8 tests green.
3. CI is green on the `m4` branch.
4. The devnet run files and runbook exist; nothing is installed.
5. The M1 spec records open decision (c) as decided and the `pullFees` closure; the README roadmap shows M4 built.
6. The merge into `main` is put to the user.

## 10. Open points carried forward

> Superseded by the Chainlink settlement design (`2026-12-21-closari-chainlink-settlement-design.md`): the Hermes items.

- The Pyth regular-session feed IDs, the Hermes key terms and the Hermes behaviour at 13:00 on early-close days are confirmed before M8; until then early-close days are not listed by the keeper.
- A fork-and-warp day for all 12 tokens with real Hermes updates (Backend §11 M4 acceptance) needs a Hermes key and an archive RPC; it joins the M3 fixture gate before M8.
- The corporate-action skip list comes from `@closari/calendar`, not built in M4; the keeper honours the on-chain `isSkipped` and the factory's own CA refusal.
- I1/I2 monitor alerts and the public status page belong to the M5 indexer and API.
- Installing the keeper on the devnet, after the merge and with the user's go-ahead.
- M1 open decision (e) (VPS deploy user) moves to M8.
- The indexer (M5) reads `owedWithdrawal(receiver)` rather than summing `WithdrawDeferred`, and reads `Distributed` for fee pulls.
- Trade gas estimates: a buy or sell estimated against a block in which the market already traded skips the accumulator writes (`_roll` returns early at the same timestamp) and comes out about 9% low; the M5/M6 trade builders must add a margin of at least 20% (the keeper already does).
- Batch bounty: if the guardian voids a day's last trading market after earlier partial settles, no later call settles anything, so the batch bounty is never paid for that day (consistent with §3.2). Corrected in M8a: `guardianVoid` needs `now < haltTs` and cannot follow a settle; the reachable path is anyone's `voidNoOpen` on the UPDOWN market (the day's last) after partial settles, when no open was recorded (`security/triage.md`).

Before the keeper runs on chain 4663 (final M4 review, 2026-12-18):

- Discovery: `START_BLOCK` must be set off 31337 (the default 0 rescans the chain). `getLogs` chunks do not shrink on range-limit errors and have no address filter. A `getLogs` error fails the whole tick, closes included. If `START_BLOCK` is after the allow-list's `AssetSet` logs, the token list silently becomes empty (alert on an empty token list). Make discovery best-effort and separate from the oracle steps.
- Snapshot: all-or-nothing, with unbounded concurrent reads. Add a concurrency limit, let the claim and deferred reads fail independently, and pin reads to the head block.
- Stuck transactions: a receipt timeout makes later sends queue behind the stuck nonce. Stop sending for the rest of the tick and replace at the same nonce with a fee bump.
- Hermes fetch timeouts, network errors and non-JSON bodies surface raw instead of as `HermesError` (retry class).
- A throwing `runMonitor` loses that tick's new trades.
- In-memory maps (alerts, claim backoffs, block times, deferred receivers, zero claims, statics, traders) grow without bound; prune them by finished days.
- Hermes mode: confirm that a listing after a voided day can still get a reference update within 120 s once the regular-session feeds stop at 16:00 (`MarketFactory._referenceFromPyth`).
- A fixed `CL_GAS` makes an aggregator needing more than 200k gas look like a reverting proxy; alert when `CrossCheck` reports round 0 although the keeper passed a non-zero round.
