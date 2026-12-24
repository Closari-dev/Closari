# Closari M7: house pool, fee router, token and staking, design

Date: 2026-12-18. Builds on the M1, M2 and M3 designs (`2026-11-21-closari-monorepo-m1-design.md`, `2026-11-21-closari-m2-lmsr-market-design.md`, `2026-11-22-closari-m3-settlement-design.md`). The M1 spec's "Cross-milestone obligations" and "Interface change log" stay binding. Sources: Backend §3.7 (HousePool), §3.8 (FeeRouter), §3.9 (ClsrToken, ClsrStaking), §3.10 (deposits by signature), §3.12 (I6, I10, I13) and §7 (T10, T11).

## 1. Goal and scope

M7 replaces the test stand-ins for the pool and the fee router with the real contracts, and adds the token and staking:

- `HousePool`: LP capital, market budgets, marks, sweeps, instant and queued withdrawals, caps, the deposit freeze;
- `FeeRouter`: the fixed 80/10/5/5 fee split, builder rebates, treasury and settler payouts;
- `ClsrToken`: fixed-supply ERC-20 with EIP-2612;
- `ClsrStaking`: base-fee discount tiers after a 7-day warm-up.

**No market, factory or oracle code changes.** `LMSRMarket` already calls `onMark`, `onSweep` and `discountBps` and serves `pullFees`; the factory already calls `allocate`, `maturedQueuePending` and `creditBounty`; the oracle already calls `creditBounty`. The market has about 1.1 KB left under EIP-170, so this matters.

**Out of scope:** the keeper (M4), indexer and API (M5), MCP (M6), the security pass and mainnet deploy (M8), the token's supply figure and distribution, and the tier thresholds (all deploy-time or timelocked values).

## 2. Decisions taken

| Topic | Decision |
|---|---|
| Fee split | 80% pool, 10% treasury, 5% settler bounties, 5% builder rebates; nothing to $CLSR holders or stakers. Fixed in code, no setter (product owner confirmed 2026-12-18) |
| Bounty shortfall | `creditBounty` credits `min(amount, bountyFund − bountyOwedTotal)`; any shortfall is dropped, never owed later (decided 2026-12-18) |
| Pool shape | A purpose-built pool with a plain ERC-20 LP share, not ERC-4626: the pool has two share prices (§3.2), which ERC-4626 cannot express |
| Listing vs sweep order (M1 open decision b) | Distribute every resolved market's fees, then sweep (the day's last traded market last), then `processQueue`, then `listDay`. The pool enforces the first step: `onSweep` refuses a resolved market whose fees are still in its escrow (`FeesFirst`, §3.3), and since `FeeRouter.distribute` and the market's `sweep` are both permissionless, anyone can distribute first. Voided markets are unaffected: their fees stay in the market for the refunds. A consequence: a USDG freeze of the router stops its `distribute` and so also holds the sweeps of resolved markets with fees, as a USDG freeze of the pool already holds every sweep. While such a freeze lasts, deposits stay frozen, `processQueue` reverts `MarketsTrading`, and once a queued request is 24 hours old `listDay` is refused too. **Amended 2026-12-22 (Chainlink settlement design C34): the factory refuses `listDay` with `SweepsPending` while deposits are frozen, so the traded sweeps come before the next listing on chain too. Whoever listed and traded the next day before the last traded sweep could keep deposits and the queue closed day after day; the holders of pool shares wait for that queue, and one stuck sweep holding back listings is the lesser harm. The rest of this row is the decision before that.** The rest of the order is a keeper rule with no further on-chain gate. The chain already refuses listings while matured withdrawals wait (§3.6), and a stricter gate would let one stuck sweep block every listing, with one exception: once any queued request is 24 hours old, a traded market whose sweep is stuck blocks listing until it is swept. This is deliberate: LPs who have waited rank ahead of new risk |
| Queue timing | A queued exit becomes payable after the next traded sweep or 24 hours after the request, whichever comes first. Fee capture around the last sweep is closed on chain: deposits reopen only at the last traded sweep, and the pool refuses to sweep a resolved market before its fees are distributed, so when deposits reopen every resolved market's fees are already in `freeCash` and a new deposit is priced with them. A deposit made once the window opens takes no share of earlier fees, whether it leaves through an instant exit or through the queue (`test/PoolFeeCapture.t.sol`). A deposit made during a trading day, before the freeze, is an ordinary LP position: it is priced at best-case marks and carries the day's market risk |
| Markets that may call the pool | Only addresses the pool funded through `allocate` (its own registry). No call to the factory on the trade path |
| Marks used at sweep | The pool subtracts its own stored values for the market, not the values the market reports |
| Refused payouts | Every queue payout to an LP, and every payout to the treasury, a builder or a settler, that USDG refuses is kept as owed; the caller's transaction does not revert, and nobody else is blocked. An instant exit is the exception: its caller picked the receiver and can retry, so a refused payout reverts the whole call |
| `allocate` transfer (planning) | A reverting USDG transfer in `allocate` re-reverts with the token's raw revert data, so an out-of-gas transfer stays empty (the factory reverts `AllocationFailed`) and a refusal stays non-empty (the factory skips, reason 3). A `false` return reverts `SafeTransferLib.TransferFailed()` |
| Deferral (planning, amended 2026-12-18) | `claimWithdrawal`, `claimBounty` and `claimTreasury` keep a refused amount owed and do not revert; `claimBuilder` leaves every market in the call unclaimed. `withdrawInstant` does not defer: a refusal reverts it. `claimWithdrawal(receiver)` is a push: anyone may call it for any receiver, so a receiver contract that cannot call the pool is still paid |
| Contract-level errors (planning) | `ZeroAddress` on the pool, token and staking constructors and on a zero LP receiver; `ZeroAmount` on a zero token supply; a deposit that would mint 0 shares reverts `Slippage`. None is an interface change |
| Extra getters (planning) | Public getters beyond the interfaces: pool `marketInfo`, `sumWorst`, `sumBest`, `freezeFrom`, `windowOpenedAt`, `queuedShares`, `owedTotal`, `queueHead`, `queueTail`, `requests`; router `treasuryOwed`, `bountyFund`, `builderReserve`, `distributed`, `builderPot`, `builderPaid`, `builderClaimed` |
| No Permit2 allowance (planning) | CLSR and CLSR-LP turn off Solady's built-in infinite Permit2 allowance: plain, revocable ERC-20 allowances |
| Seed (planning) | `DeployLocal` and the test fixture seed 300,000 USDG (2,000 USDG budgets at 0.75% need 266,667). On an anvil fork of 4663 `DeployLocal` seeds only if the deployer holds the seed, else it stops before listing |

## 3. HousePool

### 3.1 State

- `freeCash`: USDG held and not committed (a ledger, never `balanceOf`).
- `reserved`: budgets of live markets.
- `sumWorst`, `sumBest`: Σ of each live market's `vWorst = cash − max t` and `vBest = cash − min t` (≥ 0 by I1′).
- Per market: `budget`, `worst`, `best`, `live`, `traded`.
- `tradedLive`: live markets that have traded at least once.
- `freezeFrom`: the minimum `haltTs − 1800` over markets traded since `tradedLive` was last 0, which may be stricter than over live markets only (a swept market keeps its contribution until `tradedLive` returns to 0); `type(uint64).max` when `tradedLive == 0`.
- `windowOpenedAt`: the last time `tradedLive` fell to 0 (set to the deploy time at construction).
- Queue: FIFO of `{owner, receiver, shares, requestedAt}`; `queuedShares`.
- `owedWithdrawal[receiver]`: payouts USDG refused.
- Limits: `maxBudgetBps` (default 75, hard cap 500; 200 until 2026-12-23, Chainlink settlement design C39, for a pool that its own team funds only), `maxReservedBps` (default 4,000, hard cap 5,000), `exitFeeBps` (default 25, hard cap 100).

The LP share is a Solady ERC-20 named "Closari LP", symbol "CLSR-LP", 6 decimals.

### 3.2 Two prices

- `navInstant = freeCash + sumWorst`: instant withdrawals, caps, queue estimate.
- `navDeposit = freeCash + sumBest`: deposits.
- When `tradedLive == 0`, every live market is untraded (`worst == best == budget`), so the two are equal.
- `queuedAssetsEstimate = queuedShares × navInstant / totalSupply`.

### 3.3 Market side

- `allocate(market, budget)`: factory only (`NotFactory`). Checks, each with its own named error (M1 obligation 3: never empty revert data for a refusal):
  - `budget × 10_000 ≤ maxBudgetBps × navInstant` (`BudgetTooLarge`);
  - `(reserved + budget) × 10_000 ≤ maxReservedBps × navInstant` (`ReserveCapExceeded`);
  - `freeCash ≥ budget + queuedAssetsEstimate` (`QueueFirst`): queued withdrawals rank ahead of new budgets;
  - `budget > 0`, and the market not already registered (`AlreadyAllocated`).

  Effects: `freeCash −= budget`, `reserved += budget`, `sumWorst += budget`, `sumBest += budget`, register the market, then transfer `budget` USDG to the market address (it may have no code yet: the factory predicts it). Emits `Allocated`.
- `onMark(dWorst, dBest)`: only a registered live market (`NotMarket`). Updates its stored values and the sums. On the market's first mark: `traded = true`, `++tradedLive`, read `ILMSRMarket(msg.sender).config().haltTs` once and set `freezeFrom = min(freezeFrom, haltTs − 1800)`.
- `onSweep(budget, returned, lastWorst, lastBest)`: only a registered live market. A market whose `state()` is `Resolved` while its `feeEscrow()` is not 0 is refused with the contract-level error `FeesFirst()` (not in `IHousePool`): its fees must reach the pool through `FeeRouter.distribute` first. A voided market is never refused (its fees stay for the refunds). Then `reserved −= stored budget`, `freeCash += returned`, `sumWorst −= stored worst`, `sumBest −= stored best`, `live = false`. If the market had traded: `--tradedLive`; when it reaches 0, `freezeFrom = max` and `windowOpenedAt = now`. Emits `Swept(market, budget, returned)`. The market transfers `returned` before calling (M3).
- `addFees(amount)`: router only (`NotRouter`). `freeCash += amount`; the router transfers first.

### 3.4 LP side

- `deposit(assets, receiver, minShares)`:
  - Since 2026-12-23 `NotDepositor` unless `msg.sender` is the immutable `depositor` (Chainlink settlement design C38): the team funds the pool. Since 2026-12-24 others may deposit up to `depositCap` (C44).
  - `DepositsFrozen` if `tradedLive > 0 && now ≥ freezeFrom`.
  - First deposit (`totalSupply == 0`): `assets > 1_000` (`FirstDepositTooSmall`); mint 1,000 dead shares to `0x…dEaD` and `assets − 1_000` to the receiver.
  - Otherwise `shares = floor(assets × totalSupply / navDeposit)`; `navDeposit == 0` reverts `PoolInsolvent`.
  - `shares ≥ minShares` (`Slippage`); `freeCash += assets`; pull USDG with `transferFrom`.
- `depositWithAuthorization(from, assets, receiver, minShares, validAfter, validBefore, salt, v, r, s)`: the same rules, with `from` as the depositor (`NotDepositor`); the pool calls `USDG.receiveWithAuthorization(from, pool, assets, validAfter, validBefore, nonce, …)` with `nonce = keccak256(abi.encode(DEPOSIT_TYPEHASH, from, assets, receiver, minShares, salt))`, `DEPOSIT_TYPEHASH = keccak256("ClosariDeposit(address from,uint256 assets,address receiver,uint256 minShares,bytes32 salt)")`. A relayer cannot change the receiver or minimum shares without breaking the signature (Backend §3.7 audit fix).
- `withdrawInstant(shares, receiver, minAssets)`: `assets = floor(shares × navInstant / totalSupply)`, `fee = ceil(assets × exitFeeBps / 10_000)`, `out = assets − fee`; `out ≤ freeCash − queuedAssetsEstimate`, where a queue estimate above `freeCash` leaves nothing for instant exits (`InsufficientFreeCash`); `out ≥ minAssets` (`Slippage`). Burn, `freeCash −= out` (the fee stays), transfer. A transfer USDG refuses reverts the whole call with the token's revert data (or `TransferFailed` for a `false` return), as in `allocate`; nothing is deferred, since the caller picked the receiver and can retry. Allowed during the deposit freeze: worst-case marks already price it.
- `requestWithdraw(shares, receiver)`: since 2026-12-24 worth `MIN_REQUEST` (10 USDG at `navInstant`) or more, else `RequestTooSmall` (C44); moves the shares into the pool; appends to the queue; `queuedShares += shares`; returns the id.
- `processQueue(maxItems)`: anyone; only when `tradedLive == 0` (`MarketsTrading`). Oldest first, up to `maxItems`, and only matured requests: `requestedAt < windowOpenedAt || block.timestamp ≥ requestedAt + 24 hours` (made before the current window opened, or at least 24 hours ago; requests are FIFO with non-decreasing `requestedAt`, so stop at the first head item that is not matured and leave it): `assets = floor(shares × navInstant / totalSupply)`; stop (leave the item) if `assets > freeCash`; burn the shares, `queuedShares −= shares`, `freeCash −= assets`, pay the receiver. A refused transfer adds to `owedWithdrawal[receiver]` and emits `WithdrawDeferred`.
- `claimWithdrawal(receiver)`: anyone; pays `owedWithdrawal[receiver]` to `receiver` and emits `WithdrawClaimed(receiver, assets)`. Nothing owed: returns without reverting. A transfer refused again stays owed and emits `WithdrawDeferred` again for an amount already owed, so an indexer reads `owedWithdrawal(receiver)` rather than summing `WithdrawDeferred` minus `WithdrawClaimed`. The push form means a receiver contract that cannot call the pool is still paid, as with `FeeRouter.claimBounty(settler)`.
- LP shares transferred straight to the pool, rather than through `requestWithdraw`, are not a request: they stay in `totalSupply`, nobody can redeem them, and other LPs neither gain nor lose. They are locked for good. Transfers to the pool are not blocked; the pool's balance is always at least `queuedShares`.
- `maturedQueuePending()`: true if the queue head exists and the head is matured by that same rule (one shared check with `processQueue`). The factory refuses `listDay` while it is true (M1), so the keeper processes the queue before listing.

### 3.5 Limits

`setLimits(maxBudgetBps, maxReservedBps, exitFeeBps)`: timelock only; each within its hard cap (`BadLimits`); emits `LimitsSet`. `limits()` returns the three.

### 3.6 Invariants

- **I6:** `freeCash + reserved == totalDeposited − totalWithdrawn + realisedPnL + feesReceived`, where realised P&L is Σ(`returned − budget`) over swept markets.
- **I13:** `sumWorst` and `sumBest` equal the sums of the stored values over live markets; `tradedLive` equals the count of live traded markets.
- **Solvency:** `USDG.balanceOf(pool) ≥ freeCash + Σ owedWithdrawal`.
- **Queued shares:** `balanceOf(pool) ≥ queuedShares` (LP shares).
- **Fees before sweep:** every swept market that is `Resolved` has `feeEscrow == 0`.
- **I5:** each market's `returned − budget ≥ −budget` (from M3).

## 4. FeeRouter

- Constructor: `usdg`, `pool`, `factory`, `oracle`, `timelock`, initial `treasury` (the treasury multisig).
- `distribute(market)`: anyone. `factory.isMarket(market)` (`UnknownMarket`); `amount = market.pullFees()` (router-only, Resolved-only in the market). If `amount == 0`, return. Otherwise, with `bTotal = market.builderFeesTotal()`:
  - `toTreasury = amount × 1_000 / 10_000`, `toBounty = amount × 500 / 10_000`;
  - `builderPot = bTotal × 500 / 10_000` (recorded per market);
  - `toPool = amount − toTreasury − toBounty − builderPot` (80%, the builderless 5% and every rounding remainder);
  - transfer `toPool` to the pool, then `pool.addFees(toPool)`; `treasuryOwed += toTreasury`; `bountyFund += toBounty`; mark the market distributed. Emits `Distributed`.
- `claimBuilder(builder, markets[])`: anyone; pays `builder`. Per distributed market, once per (builder, market): `floor(market.feesByBuilder(builder) × 500 / 10_000)`. A refused transfer leaves every market in the call unclaimed.
- `creditBounty(settler, amount)`: oracle or factory only (`NotSettlementSource`). `credited = min(amount, bountyFund − bountyOwedTotal)`; `bountyOwed[settler] += credited`; `bountyOwedTotal += credited`. No external call, so it never reverts for a funding reason (M1 obligation 4). Emits `BountyCredited(settler, requested, credited)`.
- `claimBounty(settler)`: pays `bountyOwed[settler]`; `bountyFund −=` and `bountyOwedTotal −=` the paid amount. A refused transfer keeps it owed.
- `fundBounty(amount)`: anyone; `transferFrom`; `bountyFund += amount`.
- `claimTreasury()`: anyone; pays `treasuryOwed` to `treasury()`. A refused transfer keeps it owed.
- `setTreasury(address)`: timelock only; non-zero.
- Views: `bountyBalance()` (= `bountyFund − bountyOwedTotal`, unchanged meaning: what can still be credited), `bountyOwed(address)`, `bountyOwedTotal()`, `treasury()`.
- **I10:** for each distribution `toPool + toTreasury + toBounty + builderPot == amount`, and Σ builder claims for a market ≤ its `builderPot`.

## 5. ClsrToken

- Solady ERC-20 with EIP-2612; name "Closari", symbol "CLSR", 18 decimals.
- Constructor `(uint256 supply, address recipient)`: mints the whole supply once to the recipient (the distribution multisig); both non-zero.
- No owner, mint, burn-by-admin, pause or blocklist.

## 6. ClsrStaking

- Constructor `(token, timelock)`. Per account: `mature`, `pending`, `pendingSince`.
- `_settle(account)`: if `pending > 0 && now ≥ pendingSince + WARMUP` (`WARMUP = 7 days`), move `pending` into `mature`.
- `stake(amount)`: `_settle`; `transferFrom`; `pending += amount`; `pendingSince = now`. Mature stake is untouched (Backend §3.9). Amended 2026-12-22: the launch token comes from elsewhere and may take a cut on transfers, so `stake` measures its own balance around the `transferFrom` and credits, and emits in `Staked`, what arrived; nothing arriving reverts `ZeroAmount`. A stake is never credited with more than `amount`, even when the token raises balances during the transfer. The sum of all stakes never exceeds the balance held, and every staker can unstake all they were credited, for a token that takes its cut out of the amount and does not lower balances on its own. Three token behaviours break this and cannot be covered here: a cut charged on top of the amount (`unstake` then takes more out of the contract than it debits, and the last staker cannot unstake), a `transfer` that answers true and moves nothing (the stake is debited and the tokens stay in the contract), and a `transfer` that answers false (`unstake` reverts for as long as it does). Read the launch token's code for them before it is used (`security/triage.md`).
- `unstake(amount)`: `_settle`; take from `pending` first, then `mature` (`InsufficientStake`); transfer back. Instant.
- `matureOf(account)`: `mature`, plus `pending` if it has finished warming up.
- `pendingOf(account)`: `(pending, pendingSince)` when still warming up, else `(0, 0)`.
- `discountBps(account)`: 0 while the thresholds are unset; otherwise 3,000 / 2,000 / 1,000 / 0 by `matureOf` against `t3 ≥ t2 ≥ t1`. About four storage reads, inside the market's 50k gas cap.
- `setTiers(uint256[3])`: timelock only; `0 < t1 < t2 < t3` (`BadTiers`); emits `TiersSet`. `tiers()` returns them.
- It holds tokens only; it receives no fees and pays nothing.

## 7. Interface changes (approved 2026-12-18; logged in the M1 spec's change log by the implementing task)

All additions; no existing signature changes. `ILMSRMarket`, `IMarketFactory` and `ISettlementOracle` do not change.

| Interface | Additions |
|---|---|
| `IHousePool` | `claimWithdrawal(address receiver)` (first added as `claimWithdrawal()`; changed to the push form 2026-12-18, with event `WithdrawClaimed(address indexed receiver, uint256 assets)`); `setLimits(uint16 maxBudgetBps, uint16 maxReservedBps, uint16 exitFeeBps)`; `limits() returns (uint16, uint16, uint16)`; `tradedLiveMarkets() returns (uint256)`; `owedWithdrawal(address) returns (uint256)`; events `WithdrawDeferred(address indexed receiver, uint256 assets)`, `LimitsSet(uint16, uint16, uint16)`; errors `NotFactory`, `NotMarket`, `NotRouter`, `NotTimelock`, `AlreadyAllocated`, `BudgetTooLarge`, `ReserveCapExceeded`, `QueueFirst`, `DepositsFrozen`, `FirstDepositTooSmall`, `PoolInsolvent`, `Slippage`, `InsufficientFreeCash`, `MarketsTrading`, `BadLimits`, `ZeroAmount` |
| `IFeeRouter` | `claimTreasury()`; `setTreasury(address)`; `bountyOwed(address) returns (uint256)`; `bountyOwedTotal() returns (uint256)`; events `BountyCredited(address indexed settler, uint256 requested, uint256 credited)`, `BuilderClaimed(address indexed builder, uint256 amount)`, `TreasuryClaimed(address indexed treasury, uint256 amount)`, `TreasurySet(address)`, `PayoutDeferred(address indexed to, uint256 amount)`; errors `UnknownMarket`, `NotSettlementSource`, `NotTimelock`, `ZeroAddress` |
| `IClsrStaking` | `setTiers(uint256[3])`; `pendingOf(address) returns (uint256 amount, uint64 since)`; event `TiersSet(uint256[3])`; errors `NotTimelock`, `BadTiers`, `InsufficientStake`, `ZeroAmount` |

`abi:freeze` is rerun and `interfaces.lock.json` updated in the same commit as each change.

## 8. Deployment and mocks

- **Order:** timelock, token, staking, calendar, allow-list, pool, router, oracle, factory. The calendar, pool, router and oracle take the predicted factory address. The pool takes the predicted router; the router takes the deployed pool and the predicted oracle; the oracle takes the deployed router; the factory takes every deployed address. `DeployLocal` asserts the router, oracle and factory predictions, and the test `Fixture` also asserts the pool and router at their nonces.
- **DeployLocal** uses the real pool, router, token and staking. It seeds the pool with a first deposit large enough for the listing caps (at 2,000 USDG budgets and 0.75%, about 270,000 USDG on the local chain), sets staking tiers through the timelock, and after the smoke trade settles nothing (as in M3).
- The M1–M3 suites keep their mocks where they test only the factory or market; new integration fixtures use the real contracts.

## 9. Tests (M7 acceptance)

| Area | Tests |
|---|---|
| Pool ledger | I6 after every operation; I13 against a reference sum over live markets; solvency against `balanceOf`; donations change nothing |
| Pricing | Deposits at best-case and instant withdrawals at worst-case marks; equality when nothing has traded; first-deposit dead shares; the inflation attack (donate, then a small deposit) gains nothing |
| Caps | Each of the three `allocate` refusals with its named error, and the factory skipping that market (reason 3) instead of failing the listing; since 2026-12-22 only for `BudgetTooLarge`, while the other two revert the listing (Chainlink settlement design C33) |
| Queue | Request, refusal while markets trade, exact pricing in the window, partial processing when free cash runs out, `maturedQueuePending` timing against `listDay`, a frozen receiver deferred and claimed later |
| Freeze | Deposits blocked from `haltTs − 1800` (9:00 ET since 2026-12-23) of the earliest traded market until the last traded sweep |
| Signatures | `testFuzz_depositIntentTamper`: changing the receiver, minimum shares, assets or salt breaks the authorisation. Only the depositor's signature counts, and a late relay is bounded (Chainlink settlement design C38) |
| Bank run | Many LPs exit instantly through a trading day: instant exits stop at free cash minus the queue, the 0.25% fee stays, and the remaining LPs' value per share never falls below the worst-case marks |
| Fee router | Exact split and I10 over fuzzed fees and builder mixes; builder claims once per market; builderless share to the pool; treasury and bounty payouts; deferral on a frozen recipient; `creditBounty` capped and never reverting, including on an empty fund |
| Token | Supply minted once; EIP-2612 permit; no privileged function exists |
| Staking | Warm-up, top-up restarting only the pending lot, unstake order, tiers by amount (splitting gains nothing), unset tiers give 0, gas under the market's cap |
| Frozen pool | A USDG freeze of the pool makes `sweep` revert while trader claims are still paid (Backend §3.7) |
| Fees before sweep | The one-transaction capture (sweep every traded market, deposit, distribute, exit) reverts `FeesFirst`; after distribute-then-sweep, a deposit made in the window gains nothing through an instant exit (net of the exit fee, also at a 0 fee) or through the queue (a 0 fee share); a voided market sweeps with its fees in place |
| Invariant | A handler deposits, withdraws, queues, trades in several markets, settles, sweeps, distributes and claims: I5, I6, I13 and solvency |
| End-to-end | The M3 day with real pool and router: seed, list, trade, open, close, settle, claim, sweep, distribute, builder and treasury claims, process the queue, list the next day |

The nightly invariant job runs the pool suite at 1,000 runs × depth 200 and the oracle suite at 2,000 runs × depth 200 (inline settings in each suite), not the nightly profile's 50,000 runs.

## 10. Definition of done

1. The four contracts are implemented and the §9 tests are green in CI; coverage stays at 95% or more.
2. The §7 interface additions are made, frozen and logged.
3. `DeployLocal` deploys the real contracts; the cert-server devnet is redeployed and the site still serves.
4. Slither has no untriaged medium or high findings; the gas snapshot is updated.

## 11. Open points carried forward

- $CLSR supply and distribution, and the staking tier thresholds (deploy time and timelock).
- Pool seed size and source: it sets the budgets (at 0.75% and 96 markets, the 40% cap binds at about a 240,000 USDG pool for 1,000 USDG budgets).
- The market size headroom (about 1.1 KB) is unchanged by M7.
