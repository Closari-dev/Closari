# Security triage

Every Slither and Wake finding at medium or above is either fixed or listed here with a reason, and `bun run static:check` (`scripts/checks/check-static.ts`) fails on any that is not. A row triages a finding when its tool, detector and `Contract.function` location all match. Nothing is silenced in the source: the gate refuses any `slither-disable` or `wake-disable` comment in `contracts/src`, because Slither drops a finding when any one of its elements sits under such a comment, so a disable over one function could hide a later, different finding that merely lists it. A row of either tool whose location no longer matches a finding fails as stale, and a run of either tool with no finding fails.

The gate matches at `Contract.function` level: a second finding of the same detector in a function that already has a row passes as triaged. When a triaged function changes, re-read it against its row.

| Tool | Detector / title | Location | Decision | Reason |
|---|---|---|---|---|
| Slither 0.11.6 | `reentrancy-eth` (T1) | `MarketFactory.listDay` | False positive | `listDay` is `nonReentrant`, so the Pyth refund/fee call cannot re-enter it. The only other readers of `_days` (`dayInfo`, `marketsOf`) are views, and `pyth` is an immutable trusted contract. The ETH sent is the exact Pyth update fee; the surplus refund happens last. The second finding also lists the calls in `_createMarkets`: `pool.allocate` goes to the immutable pool, which is factory-only and `nonReentrant`, books the budget and sends USDG to the new market, and makes no call back into the factory; the market's `initialize` makes no external call (T12). |
| Slither 0.11.6 | `divide-before-multiply` (T2) | `PriorMath.cdf`, `PriorMath.uniform` | False positive | `cdf` is fixed-point WAD maths whose truncation is bounded by the A&S error budget (`test/ffi/PriorReference.t.sol` and `test/PriorMath.t.sol` cover it). `uniform` computes `(1e18/n)·n` on purpose to give the rounding dust to outcome 0. Slither 0.11.6 reports `PriorMath.cdf` (six chains of WAD steps) and `PriorMath.uniform`; until M8a its path filter dropped every finding in `src/lib/` (see the Slither path filter row). The row once also pre-empted `MarketFactory._open` and `PriorMath.liquidity` (`b` floored in base units so that `b·ln(1/p_min) ≤ budget`, then scaled by `1e12` to WAD); Slither does not report them, and the stale-row check refuses locations without a finding, so a later version that reports them needs the row extended. |
| Slither 0.11.6 | `incorrect-equality` (T3) | `MarketFactory._createMarkets`, `MarketFactory._open`, `MarketFactory._prior` | False positive | The comparisons are against sentinel values (`strikes[i] == 0` for a collapsed strike, `edges.length == 0`, `b == 0` from `PriorMath.liquidity` for an out-of-range budget) and an enum kind (`sp.kind == Kind.UPDOWN`). None depends on a balance an attacker can manipulate. |
| Slither 0.11.6 | `unused-return` (T4) | `MarketFactory._open` | False positive | `cloneDeterministic` returns the address that `predictDeterministicAddress` already computed from the same salt and was registered in `isMarket`. `initialize` is then called on that address, and a mismatch would revert. |
| Slither 0.11.6 | `incorrect-equality` (T5) | `LMSRMarket._bookFee` | False positive | `fee == 0` only skips bookkeeping when the computed fee is zero (a tiny trade or a zero-fee config). It is a value computed in the same call from `gross` and the fee schedule, not a balance an attacker can manipulate, and both branches leave the accounting consistent. |
| Slither 0.11.6 | `reentrancy-eth` (T6) | `SettlementOracle.submitClose`, `SettlementOracle.recordOpen` | False positive | Both are `nonReentrant`, as is every oracle function that makes an external call (`setBounties` is not: it is timelock-only and makes no external call), so the Pyth update-fee call and the router `creditBounty` call cannot re-enter. `pyth` and `router` are immutable trusted contracts. The ETH sent is the exact Pyth fee quoted by `pyth.getUpdateFee`, and the surplus is refunded last. The only unguarded readers of `_close` and `_open` are views (`closeResult`, `openResult`). The second `recordOpen` finding also lists the market's `setOpenReference` (through `_finalOpen`), which is oracle-only and makes no external call (T13). |
| Slither 0.11.6 | `reentrancy-no-eth` (T7) | `SettlementOracle.settleMarkets` | False positive | `nonReentrant`. The calls are to markets created by the factory (`resolve`, `voidMarket`, `setOpenReference`), which revert `NotTrading` on a final market, and to the immutable router's `creditBounty`. `batchPaid` is written after the loop, but a re-entrant `settleMarkets` is blocked by the guard, and `settleMarkets` pre-checks `state() == Trading` and skips markets that are no longer in Trading, so a second pass never re-calls them. |
| Slither 0.11.6 | `uninitialized-local` (T8) | `SettlementOracle.settleMarkets` (`settled`), `SettlementOracle._settle` (`o`, `w`), `SettlementOracle._locate` (`latest`) | False positive | Zero is the intended initial value (a counter, an unset open price, a bucket index that is counted up from 0). Solidity zero-initialises memory and stack locals. `latest` is assigned in the `try` success branch while the `catch` returns, so every path that reads it has assigned it. |
| Slither 0.11.6 | `unused-return` (T9) | `SettlementOracle._locate` | False positive | The Chainlink round tuples are destructured on purpose and only the fields used for the round location (round id, answer, `updatedAt`) are read. The other fields (`startedAt`, `answeredInRound`) carry no information the oracle needs, and every used field is validated (`updatedAt != 0`, `≤ closeTs`, phase match, next-round check). |
| Slither 0.11.6 | `incorrect-equality` (T10) | `ClsrStaking.pendingOf` | False positive | `a.pending == 0` reads the account's own pending stake, which changes only through that account's `stake` and `unstake`. It is not a token balance, and nobody else can move it to steer the comparison. A zero pending lot simply has nothing to report. |
| Wake 5.0.0 | `reentrancy` (T11) | `FeeRouter.distribute` | False positive | `distribute` is `nonReentrant`, as is every router function that pays out or reads the fee ledger (`claimBuilder`, `claimTreasury`, `claimBounty`, `fundBounty`); `creditBounty` takes calls only from the oracle and the factory. `market` must pass `factory.isMarket`, so `pullFees` and `builderFeesTotal` run on a clone of the fixed market implementation. `pullFees` is itself `nonReentrant`, router-only and Resolved-only, moves only the fixed USDG token, and zeroes `feeEscrow`, so a second pull returns 0 and the ledger written after the call cannot be credited twice. |
| Wake 5.0.0 | `reentrancy` (T12) | `MarketFactory._open` | False positive | The call is `initialize` on the clone created on the line above, from the fixed `marketImpl`. `initialize` makes no external call (its only call is the pure `MarketSettlement.validateConfig`, by DELEGATECALL) and writes only the clone's own storage. `_open` is reached only through `listDay`, which is `nonReentrant` (T1). |
| Wake 5.0.0 | `reentrancy` (T13) | `SettlementOracle._settle`, `SettlementOracle._finalOpen` | False positive | The entry points (`settleMarkets`, `recordOpen`, `finalizeOpen`) are `nonReentrant`, as is every oracle function that makes an external call (T6, T7). The calls go to markets the factory listed for the day (clones of the fixed implementation): `resolve` and `setOpenReference` are oracle-only, `voidMarket` admits only the oracle's reasons, all three require Trading, and none calls back into the oracle. The other call, `creditBounty`, goes to the immutable router and makes no external call. `_finalOpen` marks the open final before calling the market; `settleMarkets` writes `batchPaid` after the loop, which the guard covers (T7). |
| Wake 5.0.0 | `reentrancy` (T14) | `MarketSettlement.claimFor` | False positive | Library code run by DELEGATECALL in the market (a direct call to the library's `claimBatch` is refused by Solidity's library call guard). It marks the account claimed before the transfer and restores the flag only if the transfer is refused (checks, effects, interactions). It is reached only through `LMSRMarket.claim` and `claimMany`, both `nonReentrant` with the same guard as `buy`, `sell`, `sweep` and `pullFees`. The call goes to USDG, which makes no call back during a transfer; that assumption is the known issue "USDG issuer controls" below. `paidOut` and `feeEscrow`, updated after the loop, are read meanwhile only by views; `resolve`, `voidMarket` and `setOpenReference` require Trading, which a claimable market is not. |
| Slither 0.11.6 | `divide-before-multiply` (T15) | `StrikeMath.strike` | False positive | `q = (2·num + den) / (2·den)` is round-half-up of `ref8·(10,000 + bps) / (10,000·tick)` to a whole number of ticks, and `q · tick` turns that count back into a price. Dividing first is the rounding to the tick grid, done once on the exact rational (no double rounding); `packages/core/src/strikes/strikes.ts` mirrors it and the shared vectors check both. |
| Slither 0.11.6 | `uninitialized-local` (T16) | `LMSRMath.cost` (`s`), `LMSRMath.prices` (`s`), `StrikeMath.positional` (`last`), `StrikeMath.compact` (`k`), `PriorMath.floorNormalize` (`sum`, `big`), `MarketSettlement.validateConfig` (`sum`), `MarketSettlement.sweepFinal` (`hi`) | False positive | Zero is the intended start in each: sums (`s`, `sum`), a counter (`k`), the largest-so-far of non-negative values (`hi`; `lo` starts at the maximum), the index of the largest entry starting at entry 0 (`big`), and `last = 0` so only a strike above zero is kept (non-positive strikes collapse, as documented). Solidity zero-initialises stack locals. As T8, for the libraries. |
| Slither 0.11.6 | `unused-return` (T17) | `MarketSettlement.owedOf` | False positive | `finalInfo()` returns `(winner, voidReason, voidPricesWad)`; the payout needs only the winner and the void prices. The void reason does not change what an account is owed (every void pays by the time-weighted void prices), and `voidPricesWad` is non-empty exactly when the market is Voided, which is how `owedOf` tells the two final states apart. |
| Slither 0.11.6 | `reentrancy-no-eth` (T18) | `HousePool.processQueue` | False positive | `processQueue` is `nonReentrant`. In each loop pass all accounting is written before the payout (the request, `queueHead`, the burn, `queuedShares`, `freeCash`); a refused payout's deferral (`owedWithdrawal`, `owedTotal`) is recorded after it, under the guard. Slither counts the next pass's writes as written after the previous pass's call. Every other pool function that writes accounting (`deposit`, `depositWithAuthorization`, `withdrawInstant`, `requestWithdraw`, `claimWithdrawal`, `allocate`, `onMark`, `onSweep`, `addFees`) is `nonReentrant` with the same guard. Unguarded are `setLimits` (timelock only, makes no call) and Solady ERC20's `transfer`, `transferFrom`, `approve` and `permit`, which move only share balances or allowances and change neither `totalSupply` nor NAV. The call goes to USDG, which makes no call back (known issue "USDG issuer controls"). This finding has an element in Solady's ERC20 (`_burn`), so the M1 path filter dropped it as a dependency finding; the M8a `include_paths` keeps it. |
| Aderyn | n/a | n/a | Retired | Historical: Aderyn was the M1 second analyser. It was withdrawn upstream and never gated CI. Wake replaced it in M8a (D3). |
| Slither path filter (M1 to M8a) | `filter_paths` matched `src/lib/` | `contracts/slither.config.json` | Fixed | The M1 pattern's unanchored `lib/` alternative also matched `contracts/src/lib/`, so Slither never reported `MarketSettlement`, `TryTransfer` or the math libraries, and dropped every finding with an element in a filtered path (a Solady call, for example). Since M8a the config sets `include_paths` to `contracts/src/(?!vendor/)` instead: a finding is kept when any of its elements is in our sources. T2, T15 to T18 are the findings this surfaced; none is a defect. |
| forge coverage | uncovered lines and branches (M2) | Lines: `LMSRMarket.sol` 470-472 (the `_discount` assembly block), `MarketFactory.sol` 283-284 (clone and `initialize`), `PriorMath.sol` 79, `StrikeMath.sol` 32. Branches: `LMSRMarket.sol` 375 and 471, `PriorMath.sol` 32 and 33 | Accepted | Overall 98.99% lines (1373/1387) and 98.24% branches (334/340) on 2026-12-21, with the coverage profile's fuzz seed fixed (`0x4d32`), so the figures repeat run to run. The listed lines all run in ordinary tests (every listing test, every trade, `test_stakingWithoutCode_noDiscount`); their zero hits are an artifact of `--ir-minimum` source mapping, which also hides the assembly branch at 471. Branch 375 (`TradeTooLarge` once `x/1e12` exceeds `uint128`) is a defensive guard that cannot be reached: one trade adds at most `20·b` with `b ≤ uint128`, so it would take ~1e10 trades inside the price clamp. `PriorMath` 32-33 clamp the A&S tail to [0, 1e18]; the polynomial and density keep it inside that range for every input, so the clamps are defensive. |
| Decision (d), accepted risk | Pyth reference on the listing path | `MarketFactory._referenceFromPyth` | Accepted | The listing reference uses the non-Unique parse, so a lister may choose any update within 120 s. The reference only centres the strikes and the prior; it never settles anything (settlement uses the oracle's Unique parse and the tiers). Decided 2026-11-22; see the M1 spec's open decisions. |
| M3 release gates | Real Hermes fixtures | `test/fork/OracleFork.t.sol` | Gate before M8 | `test_pythUnique_realFixture` and `test_soxx_multiplierAppliedOnce` skip without Hermes fixtures in the environment. Both must pass with real fixtures before M8 (they confirm `parsePriceFeedUpdatesUnique` semantics on the deployed Pyth and that the SOXX multiplier is applied once, I11). The Chainlink round tests run against chain 4663 whenever `RPC_4663` is set. Regular-session feed ids in `config/assets.4663.json` are to be confirmed per feed before M8. |
| M7, closed on chain | Fee capture around the last sweep | `HousePool.onSweep`, `HousePool.deposit`, `FeeRouter.distribute` | Fixed | Deposits reopen only at the last traded sweep, and `onSweep` refuses a resolved market whose fees are still in its escrow (`FeesFirst`). So when deposits reopen, every resolved market's fees are already in `freeCash`, and a deposit made then is priced with them: it takes no share of earlier fees through an instant exit or through the queue, whatever the exit fee. The one-transaction route (sweep every traded market, deposit, distribute, exit) reverts. Voided markets keep their fees for the refunds and are not gated. Covered by `test/PoolFeeCapture.t.sol` and the pool invariant (every swept resolved market has no fees left in escrow). A USDG freeze of the router now also holds the sweeps of resolved markets with fees, as a freeze of the pool already holds every sweep. While it lasts, deposits stay frozen, `processQueue` reverts `MarketsTrading`, and once a queued request is 24 hours old `listDay` is refused too. |
| Decision D12, accepted | Buy gas above the 180k target | `LMSRMarket.buy` | Accepted | 262,143 gas for a cold first buy against the 180,000 target (M2 table below). The four cold staticcalls of the corporate-action stop are the threat model's T13 defence and stay; at 4663 gas prices the difference is small. Decided in the M8 spec (D12). |
| Known issue (M4), accepted | Batch bounty after a `voidNoOpen` | `SettlementOracle.settleMarkets` | Accepted | On a day whose open was never recorded, once the close is final, the day can be settled in partial `settleMarkets` ranges that leave the UPDOWN market (always the day's last) Trading. Anyone can then call `voidNoOpen`, which voids it. No market is left Trading, so no later `settleMarkets` call settles anything and none pays the batch bounty. This is a permissionless grief of at most `MAX_BOUNTY` (5 USDG) per token-day, at the caller's gas cost; settlement and payouts are unaffected, and a keeper that settles the day in one call is not exposed. `guardianVoid` cannot cause it: it requires `block.timestamp < haltTs`, so it cannot follow a settle. Listed in the review package's known issues (M8 spec §5.7). |
| Known issue (M8a), accepted | USDG issuer controls | `LMSRMarket.sell`, `LMSRMarket._signedBuy`, `MarketSettlement.claimFor`, `TryTransfer.tryTransfer` | Accepted | USDG is a fixed token whose issuer can freeze accounts and pause transfers, and could change how transfers behave. Freezes and pauses are handled: a refused payout is deferred (`TryTransfer`, `claimFor`) and a frozen trader's own trade reverts. The contracts also assume a USDG transfer makes no call back into the caller (T14). If USDG later added transfer hooks, `sell` and `_signedBuy` send USDG before `_mark` calls `pool.onMark`, so a hook run during that transfer could let the seller act on the pool (an instant exit, for example) while the pool's `sumWorst` does not yet include the trade. Accepted for launch, no contract change in M8a; listed for the external review. |

## Coverage per-file exceptions

`scripts/checks/check-coverage.ts` holds every file in `contracts/src` (vendor, interfaces and `lib/Constants.sol`, which has no code, excepted) to 90% lines and 90% branches, besides the 95% overall gate, and fails on a source file the lcov does not list. A file listed here is held to the floors in its row instead, and the row pins the measured hit/found counts exactly: any change in either count (more branches, fewer hits, or a fix) fails until the row is updated or removed. A row for a file at or above 90% on both, or absent from the lcov, fails as stale. Figures from `bun run --cwd contracts coverage` (fixed seed `0x4d32`) on 2026-12-21. `src/ClsrToken.sol` had a row until its two constructor reverts were split into one test each (`test_constructorRejectsZeroSupply`, `test_constructorRejectsZeroRecipient`): the file now measures 2 of 2 branches.

| File | Lines floor (%) | Branches floor (%) | Lines hit/found | Branches hit/found | Reason |
|---|---|---|---|---|---|
| `src/lib/PriorMath.sol` | 90 | 77 | 49/50 | 7/9 | `PriorMath.sol:32` and `:33` clamp the A&S tail to [0, 1e18]. No tested input reaches either clamp (the polynomial and density keep the tail inside the range for the inputs exercised, `testFuzz_cdf_monotoneAndBounded` fuzzes it); they are kept as guards against rounding. |

## Gas

| Measurement | Gas | Brief estimate |
|---|---|---|
| `listDay` (8 markets, mock pool), `test_firstListing_createsEightConfiguredMarkets` | 4,037,449 (`.gas-snapshot`) | ≈ 1.6M |

Forge's per-test gas excludes `setUp`, so this figure is the `listDay` call itself plus the mock market's storage-heavy `initialize` (the mock stores the whole `Config`, including the edges array, for test assertions), plus the test body's own calls (building the Pyth update, predicting addresses, assertions). It exceeds the brief's estimate and is recorded so later changes are compared against the snapshot (`snapshot:check`, tolerance 5). Re-measure with the real `LMSRMarket` in M2 for the keeper's gas budget.

## Gas (M2)

Measured 2026-11-21.

| Measurement | Gas | Target |
|---|---|---|
| `listDay` (8 real `LMSRMarket` clones, mock pool), `MarketFactoryLMSR.t.sol` `test_listDay_gas_realMarket` (`gasleft()` around `_listFri()`) | 5,592,172 | < 8,000,000 (asserted) |
| `buy` of 10 shares, first-time buyer, cold storage (`vm.cool` on market, USDG, NVDA and pool), real USDG and NVDA on a 4663 fork, `test/fork/MarketFork.t.sol` | 262,143 | 180,000 (reported, not asserted; sanity bound 300,000 asserted) |

`listDay` rose from 4.04M (mock market) to 5.59M: each real clone stores its prior, edges, virtual quantities and checkpoints at `initialize`. The keeper's gas budget must cover this per token and day.

Buy target missed by 82,143 (re-measured 2026-11-22 after the single-rounding fee fix, +418 gas); CA stop = 4 cold staticcalls; decision deferred to M8 (M2 spec §13). The figure also includes the mock pool's `onMark` writes (one of them a first write to a zero slot), which the M7 pool replaces.

## Gas (M3)

Measured 2026-11-23 with `forge test --gas-report`. The first five come from `test/SettlementE2E.t.sol` (one SettlementOracle and 8 real markets); `voidMarket` is the median from `test/LMSRMarketClaims.t.sol` (direct call on a market, 4 calls), because the end-to-end day does not void.

| Call | Gas |
|---|---|
| `submitClose` | 276,952 |
| `recordOpen` | 421,942 |
| `settleMarkets` (8 markets, resolve each) | 662,526 |
| `claim` (resolved winner; range 22,831 to 87,466) | 87,466 |
| `sweep` (median of 8; range 202,359 to 264,703) | 210,917 |
| `voidMarket` | 170,309 |

Final runtime sizes: `LMSRMarket` 23,419 B (gate 23,500), `SettlementOracle` 17,854 B, `MarketSettlement` 13,195 B.

## Gas (M7)

Measured 2026-12-18 with `forge test --gas-report` and the logged figures of `test/PoolE2E.t.sol`, `test/HousePool.t.sol`, `test/HousePoolQueue.t.sol`, `test/PoolIntegration.t.sol` and `test/ClsrStaking.t.sol`. The pool medians for `deposit` and `withdrawInstant` come from `HousePool.t.sol` and the `processQueue` median from `HousePoolQueue.t.sol`; the router and sweep figures come from the end-to-end day (8 markets, real pool and router).

| Call | Gas |
|---|---|
| `HousePool.deposit` (median) | 154,385 |
| `HousePool.withdrawInstant` (median) | 57,458 |
| `HousePool.processQueue` (median; range 23,909 to 166,429) | 105,999 |
| `FeeRouter.distribute` (E2E, a market with fees; 174,054 for a second market with fees, 48,176 for a market with none) | 208,254 |
| `FeeRouter.claimBuilder` (E2E, one builder across the day's 8 markets) | 190,887 |
| `LMSRMarket.sweep` with the real pool (E2E median of 8; range 142,799 to 205,143; includes the pool reading the market's `state()` and `feeEscrow()`) | 148,265 |
| Added gas of a market's first `onMark` (upper bound: the cooled market's Core, Times and Money slots are warm in a real trade) | 39,651 |
| `ClsrStaking.discountBps`, cold (against the market's 50,000 cap) | 9,996 |

Final runtime sizes: `HousePool` 14,588 B, `FeeRouter` 6,414 B, `ClsrStaking` 3,508 B, `ClsrToken` 1,956 B, `LMSRMarket` 23,419 B (gate 23,500).

## Chainlink stipend (M4)

`SettlementOracle._locate` reads `latestRoundData` with a fixed `CL_GAS = 200,000` stipend inside `try`. A revert makes the cross-check unavailable and Pyth governs, as with a stale round (M4 spec §3.1, decided 2026-12-18). Before the call the oracle requires `gasleft() ≥ CL_GAS + CL_GAS/63 + 10,000`, so EIP-150's 63/64 rule always forwards the whole stipend: a failure cannot be the caller starving the read to dodge the divergence check (`test_cl_gasStarvation_neverDodgesTheCrossCheck`). Only `latestRoundData` is caught; a reverting `getRoundData(clRoundId)` still reverts the submission, so a made-up round cannot dodge the check either. Slither's `unused-return` on the `try` is the same T9 pattern. With a live mock feed the EIP-150 remainder alone already makes a starved read fail the whole submission, so the guard is defence in depth; the test's `sawGuard` check is what proves the guard fires.

## Gas (M4)

Measured by the keeper's anvil end-to-end run (three tokens, eight markets each; `bun run keeper:e2e`, then `apps/keeper/gas-report.local.json`). Max / mean gas per action:

| Action | Max | Mean |
|---|---|---|
| listDay | 5,680,220 | 5,555,214 |
| recordOpen | 443,414 | 420,614 |
| submitClose | 316,306 | 276,494 |
| settle | 1,553,581 | 979,578 |
| distribute | 208,254 | 171,349 |
| sweep | 224,066 | 174,914 |
| processQueue | 122,726 | 122,726 |
| claimMany | 154,690 | 114,205 |
| claimBounty | 67,289 | 51,743 |
| claimTreasury | 64,755 | 53,355 |
| claimWithdrawal | 63,687 | 51,419 |
| finalizeClose | 126,996 | 104,196 |
| voidExpired | 92,315 | 92,315 |
| voidNoOpen | 256,838 | 256,838 |

The report has three keepers: the primary, the hot spare (Monday) and the keeper restarted on Thursday, which voids the missed opens with `voidNoOpen` before catching up the close. Max is the largest of the three; mean is the primary's, except `voidNoOpen`, which only the restarted keeper sent.

A trading day for 12 tokens: about 12 × (listDay + recordOpen + submitClose + settle) + 96 × (distribute or sweep) + claims.
