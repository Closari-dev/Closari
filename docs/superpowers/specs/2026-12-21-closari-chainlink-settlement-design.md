# Closari: Chainlink as the only settlement source, design

Date: 2026-12-21. Status: approved by the user's decision below; implemented on branch `m8` as M8s. Builds on M1
(`2026-11-21-closari-monorepo-m1-design.md`), M2, M3 (`2026-11-22-closari-m3-settlement-design.md`), M4
(`2026-12-18-closari-m4-keeper-design.md`), M7, M5a (`2026-12-20-closari-m5a-indexer-api-design.md`), M5b, M6 and
M8 (`2026-12-21-closari-m8-security-launch-design.md`). The M1 spec's "Cross-milestone obligations" and "Interface
change log" stay binding. Sources: the Chainlink round research of 2026-12-20 (every round of the 12 launch feeds on
chain 4663, walked through the proxies), a comparison against a free public quote service made on 2026-12-21 (§12),
Backend §3.3 to §3.5 and §9, Overview §5 and §14.

**User decision, 2026-12-21: "Chainlink only".** After seeing the ±0.5% precision trade-off, the user chose: "Same
free Chainlink rule with the ±0.5% void band, and remove Pyth from the contracts entirely. Simplest, but precise
settlement would need a new contract later." That choice is the approval for every contract and interface change
in this spec (§10). It overrides Backend §3.5's Pyth tiers and M3 §9.

The user asked for the work to be built without check-in questions. Every design call below is a controller
default, recorded in §3.

## 1. Goal and scope

Closari settles each daily market from one price: the Chainlink price of the stock token at the bell. Pyth, its
update fees, the Hermes service, the settlement tiers, the improvement windows and the Chainlink cross-check all go.
Settlement becomes a single permissionless call that names a Chainlink round; the contract checks that the round is
the right one, applies fixed guards, and the result is final at once.

In scope:

1. The close rule, its guards and their void reasons (§4).
2. The open reference and the fate of UP/DOWN markets (§5).
3. The tie band, the strike template and the listing-time range check (§6).
4. What is removed and what replaces it (§7).
5. The listing reference from the Chainlink proxy (§8).
6. Contract changes, file by file (§9), and the exact interfaces with change-log entries (§10).
7. Keeper, core, indexer, proof bundles and verifier levels, monitor, API, site, MCP and copy (§11).
8. The `uiMultiplier` measurement (§12).
9. Amendments to the M8 spec, including the replay (§13).
10. How the change fits into M8, what pauses, the task breakdown, risks and what is out of scope (§14 to §18).

Not in scope: precise settlement to the official close (it needs a different source and a new oracle contract
later), a fallback source, per-asset strike templates, any broadcast to chain 4663, and a devnet redeploy (a code
change never authorises a VPS deploy; AGENTS.md).

## 2. What the data shows

From the 2026-12-20 round walk (all 12 proxies, phase 1, rounds 1 to 40 excluded for the launch mis-scaling) and the
measurements in §6 and §12, over the 117 or 118 trading days from 2026-07-06 to 2026-12-18:

- **Update rule.** A new round is written when the price moves 0.5% from the last answer, or after 24 hours
  (heartbeats at 86,400 s plus about 30 s). Rounds are written from Sunday 20:00 to Friday 20:00 ET only; there are
  no Saturday rounds. Median step size is 50 to 54 bps on every feed.
- **No round at the bell.** Rounds in the 60 s before 16:00 exist on 0 to 14 of 118 days per feed. The newest round
  at 16:00 has a median age from 6 minutes (MU) to 4.8 hours (SPY); the oldest seen was 81,877 s (SPY), inside the
  86,400 s heartbeat. There is no round at 09:30 either: the 09:30 to 09:31 minute is the busiest of the day, so the
  last round before 09:30 is a pre-market value.
- **One upstream report per round.** `startedAt` is the observation time, `updatedAt` the block time of the write;
  the median gap is 12 s, the largest 1,666 s.
- **Launch mis-scaling.** The first rounds of phase 1 were about 1e8 too large (an NVDA answer of 2.03e10 followed by
  203.44). A new aggregator can start the same way.
- **Aggregators answer direct reads.** Corrected 2026-12-21 (CI and a server probe of NVDA's aggregator): the
  aggregators are `DualAggregator 1.0.0`, and although `checkEnabled()` is true and `hasAccess` is false for a
  contract, `latestRoundData()`, `latestAnswer()`, `latestRound()` and `getRoundData()` answer anyone, EOA or
  contract: their reads are not access-gated. (The walk's earlier reading, "gated, only the proxy has access", was
  wrong.) Every read still goes through the proxy, because only the proxy's round ids carry the phase (§4.1) and
  only the proxy follows an aggregator change. Proxies are `EACAggregatorProxy` version 6, phase 1, with no
  access controller and no proposed aggregator; 8 decimals; aggregator bounds are effectively unbounded.
- **Large real moves.** The largest close-to-close move in the window was +31% (NVDA, 2026-11-20 to 11-23), matched
  by the public quote data. A jump guard must allow that.
- **Token terms.** The feeds price the stock token, which is the share price times the token's `uiMultiplier`
  (§12). That is the unit Closari's strikes already use.

## 3. Decisions taken

Every row is a controller default unless it says otherwise. "Reconciles" names the source a row overrides.

| # | Topic | Decision | Reconciles |
|---|---|---|---|
| C1 | Source | The asset's Chainlink proxy is the only settlement source. Pyth is removed from contracts, services and docs. No fallback | User decision 2026-12-21; Backend §3.5 |
| C2 | Close rule | The close of day D is the answer of the last round, read through the proxy, with `updatedAt ≤ C`, where `C` is the day's snapshotted `closeTs` (16:00 ET, 13:00 on early-close days, from the exchange calendar) (§4.1) | M3 §9.3 |
| C3 | Phase rule | The round comes from the newest phase that holds a round at or before `C`: the current phase, or the phase before it when the current phase's first round is after `C`. Older phases revert `PhaseMismatch` (§4.2) | M3 §9.3 (current phase only) |
| C4 | Hint | The caller passes the round id. The contract verifies it and reverts on any other round. The result depends only on chain state and the day's snapshot, never on the caller (new invariant I18) | M3 tiers chosen by the caller |
| C5 | Timing | `settleClose` needs `block.timestamp > C + SETTLE_DELAY` (300 s, C31) and is open until `C + SETTLE_WINDOW` (7,200 s, unchanged, counted from `C`). After that, `voidExpired` makes the day `NO_PRICE` | M3 §9.3 |
| C6 | Finality | Final on the first valid call. No tiers, no improvement window, no `finalizeClose` | M3 §9.5 |
| C7 | Guards | In order: corporate action, oracle pause, `answer ≤ 0` or above `int64`, age `C − updatedAt > 87,300 s`, and the jump guard. The first that fails sets the day void (§4.4) | M3 §9.3 steps 3 to 7 |
| C8 | Staleness | `Constants.CL_STALE_MAX = 87,300` s (the 24 h heartbeat plus 15 minutes), one definition shared by oracle and factory | task brief |
| C9 | Jump guard | The answer must lie within a factor of 2 of the day's `refPrice8` (the §8 reference: the feed's latest round at the listing). Code constant | task brief |
| C10 | Void reasons | Numbering is kept. `STALE = 10` is appended. `CONF_WIDE` (1), `DIVERGENCE` (2) and `NO_OPEN` (7) are retired: never emitted, and the market rejects them | M3 §9.3 |
| C11 | UP/DOWN | Removed: the oracle's open path, the market's open reference and the factory's template flag. `Kind.UPDOWN` stays in the enum as a reserved value that no contract lists (§5) | M1 launch template; M3 §9.4 |
| C12 | Tie band | Per asset, a new allow-list field `tieBandBps`, set by the timelock within [25, 200] bps, launch value 50 for every ticker, snapshotted into `DayInfo` at listing. A market voids `TIE_ZONE` when `|S − E| × 10,000 ≤ tieBandBps × S` for any of its edges `E`: inclusive, relative to the settlement price `S`, exact integer arithmetic, not rounded to ticks (§6) | M3 §9.6 (Pyth confidence) |
| C13 | Template | Launch template: ABOVE strikes `[-500, -300, -150, 150, 300, 500]` bps, RANGE edges `[-150, 150]` bps (3 buckets). One global template; SPY and QQQ get no separate spacing (§6.3) | M1 launch template `[-500,-200,-100,100,200,500]`, `[-200,-50,50,200]`, UP/DOWN |
| C14 | Range check | At listing, a RANGE market whose inner bucket is narrower than three tie bands is skipped with new skip reason 6 (§6.4) | none |
| C15 | Listing reference | Always the proxy's latest round at the listing, with guards (§8); its id is in `refRoundId`. The close of the trading day directly before only bounds it: when that day was listed and is not void, an answer below half or above twice its close reverts `BadReferencePrice`. A listed previous day that is not final blocks (`PreviousDayNotFinal`). `listDay` is no longer payable and takes no price data. Accepted risk (d), the caller-chosen reference, is retired | M1 §4.4 (the previous close, up to 3 trading days old, until 2026-12-22); M3 open decision (d); final review of M8s |
| C16 | Allow-list | `setAsset` also requires the proxy's `latestRoundData()` to answer with `answer > 0`, and requires the proxy shape (`phaseId()` and `aggregator()` non-zero, `phaseAggregators(phaseId()) == aggregator()`), which rejects an aggregator address (the 4663 aggregators answer direct reads, so the live answer alone would not). `pythId` and `budgetUpDown` leave `Asset` | M1, M2 |
| C17 | Bounties | The close bounty goes to the `settleClose` caller whenever that call makes the day final, with a price or with a guard void. The batch bounty is unchanged. The open bounty is removed. Caps unchanged (5 USDG) | M3 §9.5, M4 §3.2, §3.3 |
| C18 | Token terms | No multiplier correction. The feed answer is already in token terms (§12); the share-price equivalent stays display only (`token8 × 1e18 / multiplierSnapshot`) | M5a §8 |
| C19 | Proof bundles | Become "Chainlink round evidence": the round, the round after it (or the phase evidence), the latest round at settlement, the guard values and the markets (§11.4) | M5a D23 |
| C20 | Verifier levels | Redefined as 0 event only, 1 rule-checked offline, 2 chain-checked from current state with any RPC, 3 chain-checked at the settlement block with an archive RPC, which also recomputes the corporate-action and pause voids (§11.5) | M5a D24, §6.7 |
| C21 | Browser check | The settlement page runs level 1 offline, and level 2 in live builds through the configured RPC. Level 3 is never run in the browser | M5b §7 |
| C22 | Monitor | Recomputes every final day at level 2, and at level 3 when the indexer's primary RPC serves historical state (M8 D32). New alerts: phase change, proxy access controller set, feed age above 20 h in the trading window, median step above 125% of the band (§11.6) | M5a §7 |
| C23 | Keeper | Settles with a round hint found by binary search in the right phase. No price source; `apps/hermes` is deleted. On anvil the keeper posts mock rounds (§11.1) | M4 §4, §5 |
| C24 | Copy | "the Chainlink price at the bell, usually within 0.5% of the exchange's closing print", with the largest gap so far next to it: 1.37% on Base (570 stock days, INTC on 2026-10-30). Until 2026-12-26 it was "accurate to ±0.5%". Never "official close". Every void rule stated next to it (§11.9) | Overview §5, §14; M6 §7 |
| C25 | Interface approval | The user's choice is the approval. The implementing task copies §10's entries into the M1 change log before the first interface edit, then runs `abi:write`, `abi:freeze` and `abi:check` | AGENTS.md; M8 §1 "no interface change expected" |
| C26 | Ordering | A new sub-milestone, **M8s** (settlement source), runs before the rest of M8a. M8a tasks that touch the changed contracts, the replay or Pyth pause until M8s merges into `m8` (§14) | M8 §4 |
| C27 | Replay | Walks Chainlink rounds through the proxies for free; an archive RPC adds token state and per-day forks. No Hermes (§13.1) | M8 D13, D14 |
| C28 | Database | One new numbered migration replaces the Pyth tables with round evidence tables. Devnet databases rebuild from `START_BLOCK` | M5a P4 |
| C29 | `openTs` | Stays in `DayInfo` and `Config` for display and the calendar. No settlement logic reads it | none |
| C30 | Precise settlement | Out of scope. A later oracle contract and factory deployment can replace this one; nothing here blocks that | User decision |
| C31 | Settle delay | Settlement opens five minutes after the bell: `SETTLE_DELAY = 300` s, a code constant, so the earliest valid second is `C + 301`. A launch aggregator can hide a new round from the proxy it treats as its SVR proxy until a cutoff set by its owner has passed. After the delay every round written at or before the bell is visible for any cutoff up to 300 s, as long as fewer than the aggregator's `maxSyncIterations` newer rounds are still hidden (§4.1), so a caller cannot choose the price by choosing the second (I18). The window still ends at `C + SETTLE_WINDOW`, and no interface changes. The D10 feed check fails a configured proxy that is its aggregator's SVR proxy (§4.1, §13.2, §16) | C5 as planned on 2026-12-21 (`block.timestamp > C`); final review of M8s, 2026-12-22 |
| C32 | The reference and the multiplier | The listing reference does not depend on the token's multiplier. A feed answer and a close are token prices, which a share split does not move (§12), so neither is restated and no multiplier is compared: none appears in contract arithmetic (I11, now without an exception), and `lib/PriceMath.sol` is deleted. `multiplierSnapshot` stays for the corporate-action checks and the share price shown beside a token price. The rule before it multiplied the previous close by the change of the multiplier, which put the reference N times too high after an N:1 split (§8) | M1 §4.4 and §8 as planned on 2026-12-21 (the close times the current multiplier over its snapshot); final review of M8s, 2026-12-22 |
| C33 | A budget with no room yet | `ReserveCapExceeded` and `QueueFirst` from the pool revert the whole listing with the pool's own error, and the day stays listable: both clear with a sweep, a queue run or a deposit. Every other named refusal still skips that market (reason 3) | M1 §4.4 (every refusal skipped the market, for good); final review of M8s, N1 |
| C34 | No listing while deposits are frozen | `listDay` reverts `SweepsPending` while a traded market of an earlier day is unswept (`block.timestamp ≥ HousePool.freezeFrom()`). The error and the small `IPoolFreeze` view are declared in `MarketFactory.sol`, so no frozen interface changes | M7 §2 (the listing order was a keeper rule only); final review of M8s, N2 |
| C35 | Listing ends at the open | `listDay` reverts `TooLate` from the session's `openTs` on. Since 2026-12-23 one hour earlier (C37) | M1 §4.4 check 4 (until 70 minutes before the close); final review of M8s, N3 |
| C36 | Trading ends at the open | `haltTs = openTs` (9:30 ET) for every market, early-close days included. The fee ramp is 9:00 to 9:30 ET and the void average 8:30 to 9:30 ET. The late-hour cap is gone. §8.1 | 10 minutes before the close (M1 §4.4, M2 §6) until 2026-12-23; launch decision |
| C37 | No listing in the last hour before the halt | `listDay` reverts `TooLate` when `block.timestamp + 3,600 ≥ openTs` (`NO_LISTING_BEFORE_HALT`). Replaces C35's cutoff | launch decision, 2026-12-23 |
| C38 | One depositor (until C44 opened the pool) | Only `HousePool.depositor()` may deposit, as `msg.sender` of `deposit` or as `from` of `depositWithAuthorization`; everybody else gets `NotDepositor`. It is a constructor argument and cannot be changed. The team funds the pool. Shares, exits and the queue stay as they were | M7 §3.4 (anyone); launch decision, 2026-12-23 |
| C39 | Budget cap | The hard cap of `maxBudgetBps` is 500 (one market may take up to 5% of the pool). It holds for a pool that its own team funds: a pool open to others must not use this version's limits without a new decision, which C44 is | M7 §3.1 (200); launch decision, 2026-12-23 |
| C40 | USDG sent by a plain transfer | `HousePool.bookTransfer()`, for the depositor only, books it as the pool's cash and mints no shares. It needs at least 1e6 shares (`TooFewShares`) and something to book (`ZeroAmount`). The team always leaves at least 1,000,000 shares in the pool. §8.1 | such USDG was lost; launch decision, 2026-12-23 |
| C41 | Void prices of a corporate action | `CORP_ACTION` pays every share its market's opening price (`priorWad`), with the fees back. Every other reason pays what it paid (a tie follows since C43). §8.2 | M3 §5 (the averages of the hour before the halt); audit of 2026-12-23, M-1; decided by the user the same day |
| C42 | The smallest market | `Constants.B_MIN` is 1 share (1e6 base units), so a market opens from a budget of 0.70 USDG at even prices and 3.92 USDG at the 2% floor. Nothing else in the contracts changes. It lets a pool of 100 USDG open one market for each of three stocks. §8.3 | 100 shares (M2 §2) until 2026-12-24; decided by the user that day |
| C43 | Void prices of a tie | `TIE_ZONE` pays every share its market's opening price (`priorWad`), with the fees back, like C41. `ORACLE_PAUSED`, `NO_PRICE`, `BAD_PRICE` and `STALE` keep the averages of the hour before the halt, `GUARDIAN` those of the whole life. §8.2 | the averages (M3 §5) until 2026-12-24; review of the small-pool version, M-1; decided by the user the same day |
| C44 | Everybody may deposit, up to a cap | `HousePool.depositCap`, 0 at the deployment: closed. Anybody but `depositor` may deposit while the pool's value for deposits, theirs included, is within the cap and somebody holds shares. The timelock sets it, the guardian can only close it. Withdrawals never depend on it. A queued request is worth 10 USDG or more. Launch: 10,000 USDG for the whole pool. The hard caps of C39 stay; the launch setting for all open markets is 2,000 bps. §8.4 | C38 (the team only) from 2026-12-23 to 2026-12-24; user decision |
| C45 | Closari on Base | The token of a market is a `StockView`: one per B20 stock token and oracle registry, made by `StockViews`. It answers the reads of `IStockToken`, the pause from Coinbase's registry. The existing contracts do not change. No price is divided by a multiplier, and no change of the multiplier is hidden. §8.5 | Robinhood Chain's beacon proxies (C16 stays for the feeds); user decision of 2026-12-25 |
| C46 | The launch on Base | Six stocks, NVDA, TSLA, AMZN, GOOGL, INTC and MSTR, one market a day each on the price at listing, 2 USDC a market. The strike step is each stock's own: 0.50 USD, and 0.10 for INTC and MSTR, whose price is near 60 USD. The pool starts with 100 USDC, one market may take 5% and all open ones 20%. PLTR joins later: it is in `contracts/config/assets.8453.json` under `assets` and not under `tickers`. A whole day needs a pool of 60 USDC, two days at once 120, so a day is swept before the next is listed (`test/SmallPool.t.sol`) | Three stocks at 3 USDG (C42); user decision of 2026-12-26 |

## 4. The close rule

### 4.1 Definition

For a listed (token, day) with snapshot `d = factory.dayInfo(token, dayId)` and `C = d.closeTs`:

- Let `P` be the phase of `proxy.latestRoundData().roundId` (the top 16 bits of the 80-bit id) at the settling call.
- The **close round** is the round with the largest `updatedAt ≤ C` in the newest phase `p ∈ {P, P − 1}` that holds
  any round with `updatedAt ≤ C`. Rounds are written in order inside a phase, so "largest `updatedAt`" is "last".
- The **settlement price** `S` is that round's `answer`: token terms, 8 decimals, never multiplied (I11).

`updatedAt` is the block time at which Chainlink wrote the round. A round observed before `C` but written after it is
not the close round; with a 12 s median write delay this happens on a few days a month and moves `S` by one step at
most. Because `settleClose` needs a block time after `C`, and block times on one chain never go back, no aggregator
can write a round with `updatedAt ≤ C` after the call, so each phase's last round at or before `C` is fixed once `C`
has passed. Which phase supplies the close round is not: `P` is read at the settling call, and an aggregator switch
inside `(C, C + SETTLE_WINDOW]` to an aggregator that already holds rounds at or before `C` moves the close round to
the new phase for a settlement that lands after the switch (§16, "Aggregator switch inside the settle window").

**A round that is written is not always visible (C31).** The 4663 aggregators are `DualAggregator 1.0.0`, the type
Chainlink uses for Smart Value Recapture (SVR). One aggregator serves two proxies and can answer them differently.
Checked on 2026-12-22 against the verified source of the deployed contract (Sourcify, chain 4663, runtime match) and
with a local test that runs that source:

- **Standard proxy.** A round written at time `T` is readable as soon as `block.timestamp > T`. (Only a round sent
  through the secondary path is hidden, and only within the same second.) So once `block.timestamp > C`, every round
  with `updatedAt ≤ C` is visible and the rule above is exact. All 12 configured `clFeed` values are standard proxies.
- **SVR proxy.** Its address is an immutable in the aggregator's code. A round written through the public path at time
  `T` stays hidden from it until `T + cutoffTime < block.timestamp`: `latestRoundData()` answers with an earlier round,
  and `getRoundData(id)` answers zeros for the hidden one. Every launch feed has an SVR proxy wired, no round has come
  through the secondary path so far, and the cutoff time is 1 s on all 12. The aggregator's owner can change it with
  `setCutoffTime`.
- Chainlink's documentation lists Robinhood Chain among the SVR chains and says SVR is on by default for some feeds on
  Base and Ink.

If a new aggregator ever treated Closari's proxy as its SVR proxy, a `settleClose` sent right after the bell could pass
with the round before the true close, because that round would still look like the latest one. The caller would then
choose between two prices by choosing the second it settles in, which breaks I18. The oracle is immutable, so the
protection is in the contract from the start: settlement opens only when `block.timestamp > C + SETTLE_DELAY`. By then
every round with `updatedAt = T ≤ C` is visible on a standard proxy, and on an SVR proxy when both of these hold:

- The cutoff is at most `SETTLE_DELAY`, since then `T + cutoffTime ≤ C + SETTLE_DELAY < block.timestamp`.
- Fewer than the aggregator's `maxSyncIterations` newer rounds are still hidden. For its SVR proxy the aggregator steps
  back through at most that many rounds to find one whose cutoff has passed. The value is an immutable: 20 on NVDA's
  deployed aggregator, not read on the other 11. When all of them are hidden, it answers with the latest round that came
  through the secondary path, which can be old, or with none. The proxy then shows an older round as its latest: the
  rule accepts that round and refuses the true close round. This can happen at a cutoff below 300 s too, with 20 rounds
  inside it.

Outside either condition the protection ends (§16).

### 4.2 The hint and how the contract checks it

`settleClose(token, dayId, roundId)` takes the close round's id from the caller. Write `p = roundId >> 64`,
`r = roundId & (2^64 − 1)`, `L = latestRoundData().roundId`, `P = L >> 64`, `a = L & (2^64 − 1)`.

1. `r ≠ 0`, else `BadRound`.
2. **Current phase** (`p == P`): `r ≤ a`; `getRoundData(roundId)` has `0 < updatedAt ≤ C`; and either `r == a` (the
   hint is the latest round) or `getRoundData(roundId + 1).updatedAt > C`. Any failure reverts `BadRound`.
3. **Phase boundary** (`p == P − 1`, `P > 1`): the current phase holds no round at or before `C`, shown by `a == 0`
   or `getRoundData((P << 64) | 1).updatedAt > C` (else `PhaseMismatch`). The hinted round has
   `0 < updatedAt ≤ C`, and the next round of phase `p` is absent or after `C` (else `BadRound`).
4. Any other phase reverts `PhaseMismatch`.

Every read goes through the proxy (`d.clFeed`, snapshotted at listing, I17). The proxy routes an old phase's ids to
that phase's aggregator. The reason is the phase, not access: an aggregator's own round ids carry no phase, and
only the proxy follows an aggregator change (§2: the 4663 aggregators answer direct reads too).

Absence of the next round in an old phase: an OCR aggregator returns zeros for an unknown round, an older one
reverts. That one read (step 3 only) runs in `try` with the existing `CL_GAS` stipend and the `ClGasTooLow`
pre-check, so a caller cannot starve it to fake "absent": a revert with the full stipend, or `updatedAt == 0`, means
absent. Every other read is a plain call; if the proxy reverts, `settleClose` reverts, and after the window
`voidExpired` ends the day as `NO_PRICE`.

There is no `roundId == 0` form. If no phase qualifies (the feed wrote nothing before the bell, or two aggregator
changes after it), nobody can settle and the day becomes `NO_PRICE` through `voidExpired`.

### 4.3 Timing and finality

| Call | Requires | Effect |
|---|---|---|
| `settleClose` | listed (`NotListed`); `block.timestamp > C + SETTLE_DELAY` (`TooEarly`); `block.timestamp ≤ C + SETTLE_WINDOW` (`TooLate`); not final (`AlreadyFinal`); a valid hint (§4.2) | Runs the guards (§4.4), stores the result, final at once, pays the close bounty to the caller, emits `CloseSettled` and `DayFinal` |
| `voidExpired` | listed; not final; `block.timestamp > C + SETTLE_WINDOW` (`TooEarly`) | Final with `NO_PRICE`, no bounty, emits `DayFinal` |
| `settleMarkets` | a final close (`NotFinal`) | Unchanged from M3 §9.6 apart from the band (§6) and the UP/DOWN removal |

I8 (a final result is never written again) holds. I14 becomes: every market can be final by
`C + SETTLE_WINDOW` plus one block, whatever the callers do. **I18 (new):** the stored close result is a function of
chain state at the settling block and the day's snapshot; the caller's hint can only make the call revert.

### 4.4 Guards and day voids

Checked in this order; the first that fails sets `dayVoid`, the day is still final, and every market voids with that
reason in `settleMarkets`:

| # | Check | Void | Notes |
|---|---|---|---|
| 1 | Corporate action: `uiMultiplier() ≠ snapshot`, or `newUIMultiplier() ≠ snapshot` with `effectiveAt ∈ [createdTs, C + CA_AFTER]` | `CORP_ACTION` | M3 rule, read at the settling call |
| 2 | `oraclePaused()` on the token | `ORACLE_PAUSED` | M3 rule |
| 3 | `answer ≤ 0`, or `answer > type(int64).max` | `BAD_PRICE` | `price8` stored as 0 |
| 4 | `C − updatedAt > CL_STALE_MAX` (87,300 s) | `STALE` | Catches a halted feed; the longest age seen at a bell was 81,877 s |
| 5 | Jump: `2 × S < refPrice8` or `S > 2 × refPrice8` | `BAD_PRICE` | Catches a mis-scaled aggregator (about 1e8 at launch); the largest real move seen was +31% |

The corporate-action and pause checks are evaluated once, in the settling call, so there is no "frozen at the first
submission" state any more. `price8` stores the answer whenever it fits `int64`, void or not, so the evidence shows
what the feed said; the factory reads `price8` only from a day with `dayVoid == NONE`.

Guard failures are final, not retryable: the close round is unique (§4.1), so a second call would read the same
round. There is no guardian override after the halt; the guardian keeps M3's path, `guardianVoid` before `haltTs`,
which is before the open since C36 (§8.1).

### 4.5 Bounties

`closeBounty` is credited to the caller of the `settleClose` that made the day final, also when a guard voided it:
that call did the work the day needed. `voidExpired` pays nothing. `batchBounty` keeps M4 §3.2 (the call that leaves
no market of the day trading). `setBounties(closeBounty, batchBounty)` keeps `onlyTimelock` and the 5 USDG cap.
Proposed values: 2 USDG per final close, 1 USDG per finished batch (M3's figures).

## 5. Open reference and UP/DOWN

The same rule at the open would be: the answer of the last round, through the proxy, with `updatedAt ≤ openTs`
(09:30 ET). It is well defined and checkable, but it fails as a product:

- The 09:30 to 09:31 minute is the busiest of the day on every feed, because the opening prints arrive after the
  bell and are written about 12 s later. The last round at or before 09:30 is therefore a pre-market value, often
  from the previous evening on SPY, QQQ and AAPL.
- Both ends carry ±0.5%, so a fair tie band is 1%. On the window's data a 1% band voids 17% (MU) to 80% (SPY) of
  UP/DOWN markets, 44% across the 12 tickers; even a 0.5% band voids 7% to 50%.

**Decision (C11): UP/DOWN is removed.** `recordOpen`, `finalizeOpen`, `voidNoOpen`, `openResult`, `OPEN_WINDOW`, the
open bounty, `ILMSRMarket.setOpenReference`, the market's open checkpoint and `AwaitingOpen` pause, and the
factory's `upDown` template flag all go. `Kind.UPDOWN` stays as enum value 2 so stored kinds and decoders keep their
numbering; `validateConfig` rejects it (`BadConfig`), so no market of that kind can exist. Skip reason 5 is retired.
This also removes M8's known batch-bounty grief (`voidNoOpen` after partial batches) and frees code in `LMSRMarket`,
whose 1.1 KB headroom was an M8 risk. Bringing UP/DOWN back needs a precise open source and a new spec.

## 6. Tie band and strikes

### 6.1 Why the band exists

The feed only moves on 0.5% steps, so the market price at the bell lies within about 0.5% of `S`. If a strike is
more than that from `S`, the true price at the bell is on the same side of it as `S`, and the outcome is what a
precise price would have given. Inside the band the answer is uncertain, so the market voids and every position is
paid its market's opening price, with fees refunded (C43, §8.2). Until 2026-12-24 it was the void price of M3 §5, the
60-minute time-weighted average before `haltTs`.

### 6.2 Rule and parameters

- `TIE_ZONE` when `|S − E| × 10,000 ≤ tieBandBps × S` for the ABOVE strike, or for any RANGE edge. Inclusive.
  Relative to `S`, as the feed's deviation threshold is relative to its last answer.
- `tieBandBps` is per asset (C12) because Chainlink sets the deviation threshold per feed and may change it. All 12
  launch feeds use 0.5%, so all launch values are 50. The timelock may move a value within [25, 200]; the change
  applies to days listed after it, never to a listed day (snapshot, I17). The rule for operators: the band is never
  below the feed's deviation threshold. The monitor alerts when a feed's median step exceeds 125% of its band
  (§11.6, P19).
- No tick rounding of the band. Strikes stay on the asset's tick (`StrikeMath`, unchanged); the band is a price
  distance. On SPY at about $720 with a $0.50 tick the band is ±$3.60, about ±7 ticks; on NVDA at about $130 it is
  ±$0.65, about 1.3 ticks.

### 6.3 Template and measured void rates

Void rate per market on the window's feed closes, with the reference set to the previous feed close, strikes
rounded to $0.50 and a 50 bps band:

| Strike distance | ±1% | ±1.5% | ±2% | ±3% | ±5% |
|---|---|---|---|---|---|
| All 12 tickers | 16% | 12% | 10% | 5% | 2% |
| SPY | 21% | 9% | 6% | 1% | 0% |
| QQQ | 23% | 14% | 10% | 4% | 0% |

| Market | Current template | Launch template (C13) |
|---|---|---|
| ABOVE, mean over the ladder | 9.3% (±1, ±2, ±5) | 6.3% (±1.5, ±3, ±5); SPY 3.3%, QQQ 6% |
| RANGE | 36% to 84% (edges ±0.5, ±2: the middle bucket can never win) | 15% to 38%, mean 25% (edges ±1.5) |

The current RANGE template is unusable under a 0.5% band: its middle bucket (±0.5%) is exactly two bands wide, so
any price inside it ties one of its edges. The launch template moves the near ABOVE strikes to ±1.5% and gives RANGE
three buckets: down more than 1.5%, within 1.5%, up more than 1.5%.

**SPY and QQQ spacing.** Not widened separately. A strike that is interesting on a low-volatility ETF (a 15% to
85% chance) sits inside about one daily standard deviation, where a 0.5% band voids roughly a fifth of days whatever
the spacing; spacing further out lowers voids only by making the markets near-certain. The global ±1.5% ladder
already brings SPY to 3.3% and QQQ to 6%. Per-asset templates would need a new interface and are out of scope.
The template stays a timelocked value, so the replay (§13) can move it before launch.

### 6.4 Listing-time range check

A RANGE inner bucket `[e_j, e_{j+1}]` can only win when it is wider than two bands. At listing, after strikes and
edges are computed, the factory skips the RANGE market with **skip reason 6** when any inner bucket has
`(e_{j+1} − e_j) × 10,000 < 3 × tieBandBps × e_{j+1}`, which leaves a winnable core at least one band wide. ABOVE
markets need no check: each has one edge. With the launch template and a 50 bps band the middle bucket is 3% wide
against a 1.5% minimum, so no launch asset skips.

## 7. What goes, and what replaces it

| Removed | Replaced by |
|---|---|
| Pyth update fees (`msg.value`, `getUpdateFee`, refunds) | Nothing. Settlement and listing cost gas only and are non-payable. The treasury no longer funds Pyth fees (M4 §5.7 note) |
| Tiers A, B and C and their publish-time windows | One close round per day (§4.1), found by rule, not chosen |
| `IMPROVE_WINDOW`, `finalizeClose`, `finalizeOpen` | Final on the first valid `settleClose` (C6) |
| Chainlink cross-check (`CrossCheck`, `CL_FRESH`, `CL_DIVERGE_BPS`) | Chainlink is the source. `CloseSettled` carries the round evidence |
| `CONF_WIDE` (Pyth confidence above 0.5%) | `STALE` (feed age) and the jump guard (`BAD_PRICE`) cover a feed that is not usable |
| `DIVERGENCE` | Retired: no second source |
| Tie zone at Pyth confidence (`conf8`) | The per-asset tie band (§6) |
| `NO_OPEN`, `recordOpen`, `voidNoOpen`, `openResult`, open bounty | Retired with UP/DOWN (§5) |
| `submitClose(token, dayId, tier, pythUpdate, clRoundId)` | `settleClose(token, dayId, roundId)`: permissionless, a hint, a bounty for the caller |
| Listing reference from a caller-supplied Pyth update within 120 s | The proxy's latest round with guards (§8) |
| `apps/hermes`, the keeper's `prices` module, the Hermes key and its terms | Proxy reads through the keeper's existing RPC |
| Pyth proof levels (decode, Merkle, guardian quorum) and `guardian-sets.json` | Round evidence and levels 0 to 3 (§11.4, §11.5) |

## 8. Listing reference

`listDay(token, dayId)` keeps every M1 check (pause, asset listed and genuine, session, previous close passed, not
too late, corporate action, queue). When the trading day directly before was listed and is not final, it reverts
`PreviousDayNotFinal`; an older listed day that is not final does not block, because each day settles or expires by
itself and its markets keep their budgets reserved in the pool until they are swept.

**The reference is always the feed's latest round (C15).** `listDay` reads `latestRoundData()` from the asset's proxy and
requires:

- `answer > 0` and `answer ≤ type(int64).max`, else `BadReferencePrice`;
- `updatedAt ≤ block.timestamp` and `block.timestamp − updatedAt ≤ CL_STALE_MAX`, else `ReferenceStale`;
- a **scale guard**, `20 × tickPrice8 ≤ answer ≤ 1,000,000 × tickPrice8` (with a $0.50 tick: $10 to $500,000), else
  `BadReferencePrice`;
- the **previous close as a bound**: when the trading day directly before was listed and has a non-void close,
  `close ÷ 2 ≤ answer ≤ close × 2`, else `BadReferencePrice`. The close is never the reference itself.

The last two catch a mis-scaled feed, which the settlement jump guard could not, since that guard is anchored on this
reference. The round id is stored as `DayInfo.refRoundId` and emitted in `DayListed`. The answer is in token terms
already; it is never multiplied, and no multiplier is compared (C32).

**Why not the previous close.** A close is right only for as long as the price stands still. Three rules that used one
were tried, and each let one trader, who bought the obvious side of every market of one token five hours before the
bell, take the pool's budgets (real pool, router, markets and oracle; 2,000 USDG a market):

| Rule | When it was wrong | The trader took | The same trades from the right price |
|---|---|---|---|
| The close times the change of the multiplier (M1) | The two days after a 10:1 split listed at $1,881.20 instead of $188.12 and voided | 16,605 over both days | −45,233 |
| The last close within 3 trading days | A missed or void day before the listing, and a 5% fall | 8,205 | −22,341 |
| The close of the day directly before | A listing the next morning, after a 5% fall overnight | 8,205 | −22,341 |

A listing is late when no keeper runs, when listing is paused, when a matured withdrawal queue blocks it, or when the day
before settles late in its window. On a normal day the keeper lists minutes after the bell, and the latest round is
mostly the close round itself. A split needs no special case: the share price falls by N and the multiplier rises by N,
so the token price does not move (§12). One has happened on 4663: the SOXX token's multiplier went from 1.000451 to
3.001353 at 2026-11-05 14:30:00 UTC, a real 3:1 split.

**When a day can be listed (C35, C37).** From the close of the trading day before until one hour before the day's own
session opens; from then on, `listDay` reverts `TooLate`. Opening prices assume a full day of volatility (`volBps`). A lister who knows how
much of the day is left, and trades in the same transaction, gains the difference even when the reference is exact. For
one NVDA token-day, after fees, that is about 70 USDG with 80% of the daily volatility left, roughly the morning of the
day, and 1,300 to 2,100 USDG with 30% to 40% left, which the rule before this one allowed (until 70 minutes before the
close). The last hour is closed too, so that every market has a full fee ramp and a full 60-minute void average. The
cost: a day that nobody has listed by 8:30 ET is lost.

**Room in the pool (C33, C34).** A settled market keeps its budget reserved until it is swept, and anyone may list the
next day before that.

- A budget the pool has no room for yet reverts the listing, and the day stays listable (C33). It used to be skipped,
  which fixed the day without that market for good: with room for one day under the reserve cap, whoever listed after the
  earliest sweep left the next day with one of its seven markets.
- No listing while the pool's deposits are frozen (C34). Deposits and the withdrawal queue reopen at the last traded
  sweep. Whoever listed the next day before that sweep, and traded one unit on it, kept both closed for that day too, and
  could do so again every day. The holders of pool shares wait for that queue, so this weighs more than the harm on the
  other side: one sweep that is stuck now holds back every listing. A listing that is late takes the price of its own time (C15).

**What the caller can choose.** Anyone may list, so the caller picks the second and with it the round (M1 open decision
(d), a reference the caller picks from any update within 120 s, stays retired: only the latest round counts). The table
shows the most a trader can expect to take from one token-day when the reference is off by that much, if they alone know
the true price: seven markets of the launch template, 2,000 USDG a market, before fees.

| Reference off by | Daily volatility 1.0% (SPY) | 3.0% (NVDA) | 4.1% (PLTR) |
|---|---|---|---|
| 0.5% | 135 USDG | 64 | 42 |
| 1% | 487 | 253 | 170 |
| 2% | 2,131 | 987 | 668 |
| 3% | 4,207 | 2,104 | 1,452 |

Most of the time the round is within one step (0.5%) of the market. It can be further off:

- **A slow write.** Rounds have been written up to 1,666 s after their observation (§2).
- **A pause.** `listDay` is refused while the issuer pauses the oracle. Right after the pause the latest round is the one
  held from before it, up to 24 h 15 min old.
- **A feed that has stopped** passes the staleness guard for the same 24 h 15 min.

The keeper lists within minutes of settlement, which leaves a caller few rounds to choose from. After an oracle pause the
guardian keeps listing paused until the feed has written a new round.

**What the rules cost.** They can hold a listing back, and a day still unlisted one hour before its session is lost:

- **A day that waits for `voidExpired`.** A token-day without a usable round cannot be settled before 18:00 ET. If one of
  its markets has traded, no token can be listed until that day is voided, settled and swept, a few minutes later. Anyone
  can take each step.
- **A pool with room for one day.** The next day lists only after all sweeps, which is the keeper's order anyway. A token
  whose seven budgets do not all fit opens none of them. The cap is measured against worst-case marks, so trades on the
  tokens listed earlier in the evening lower it: size the pool with room above one day.
- **A weekend.** The feed writes nothing from Friday 20:00 to Sunday 20:00 ET. A listing made later than about Saturday
  20:15 ET waits for the opening round on Sunday evening (`ReferenceStale` until then; the keeper tries again by itself).
- **A price below 20 ticks** ($10 at a $0.50 tick). The token cannot list (`BadReferencePrice`) until its price recovers
  or the timelock sets a smaller tick, which takes 48 hours. Set the smaller tick well before a token gets there.
- **A real move beyond a factor of 2** between a close and the next listing. That day cannot be listed. The day after it
  can: its day before was not listed, so no close bounds it.
- **A mis-scaled feed after a void.** When a wrong answer beyond a factor of 2 voids a day (`BAD_PRICE`) and the feed
  still gives it, that day has no close, and the next listing takes the answer if it passes the scale guard. The contract
  cannot tell this from a real move. The guardian skips the next day (`setSkip`) until the feed has been checked.

M8 D54 (a void streak forcing a listing after the open) no longer applies.

### 8.1 The launch version: trading ends at the open, the team starts the pool

**Trading hours (C36, C37).** A day's markets trade from their listing, usually minutes after settlement of the day
before, until that day's session opens at 9:30 ET. The market maker's prices do not follow the stock, so nobody trades
against them while the exchange is open. The result still comes from the bell: settlement, the void rules and the
calendar are unchanged.

| Day D (ET) | Regular day | Early-close day |
|---|---|---|
| Latest listing | before 8:30 | before 8:30 |
| Fee ramp | 9:00 to 9:30 | 9:00 to 9:30 |
| Void average (all voids but the guardian's and a corporate action's) | 8:30 to 9:30 | 8:30 to 9:30 |
| Trading ends (`haltTs`) | 9:30 | 9:30 |
| Pool deposits closed, once a market has traded | from 9:00 until the last traded sweep | the same |
| Bell | 16:00 | 13:00 |
| Settlement opens | 16:05:01 | 13:05:01 |

- **From the open to the result** nobody can buy or sell, and positions wait for the bell. Claims of earlier days, pool
  exits (`withdrawInstant`) and queue requests go on.
- **A guardian void is possible only before the open**: for a closure that is known by then, such as a day of mourning or
  a storm. It pays the average over the market's whole life.
- **A closure during the session** has no guardian void, and nobody can trade on it any more. The normal rules cover it:
  if the issuer pauses the token's oracle until settlement, the day voids `ORACLE_PAUSED` at the averages of 8:30 to
  9:30 ET. Without a pause the last round written by the bell settles the day. That round can be from before the closure;
  it voids `STALE` only when it is more than 87,300 s old at the bell.
- **The late-hour cap is gone.** It limited each account's net buys in the hour before the close, when trades could still
  follow the price. No trade happens then any more. `ILMSRMarket.LateHourCap` stays in the frozen interface and is never
  thrown.
- **Early-close days** have the same trading hours. The keeper leaves them out unless `LIST_EARLY_CLOSE=true`, as before.

**Who funds the pool (C38).** The Closari team, and since C44 (§8.4) others as well. This is how it was until then: `HousePool.depositor()` is set at deployment, for good. What else reaches
the pool mints no shares: fees (`addFees`, from the router only), what a swept market returns, and USDG sent to the
address by a plain transfer, which counts only once the depositor books it (C40). The depositor may name any receiver for its shares, and shares can be transferred, so
others can hold shares, but nobody else can put money in.

- A deposit by signature needs a signature of the depositor in the `v, r, s` form, which a contract wallet cannot give: a
  multisig depositor uses `deposit`. For a depositor with a key, whoever relays the signature picks the second inside the
  signed window and nothing else. The nonce binds receiver, amount and `minShares`; the USDG moves only into the pool; a
  worse price than `minShares`, a closed pool and an expired window refuse. Sign with a short window, and cancel with
  USDG's `cancelAuthorization`.
- The depositor cannot be replaced. If it is lost, the pool takes no new money, while exits, trading and settlement go on.
  The pool's money belongs to the holders of its shares: if the lost address holds them too, their part cannot be taken
  out by anybody.
- **A plain transfer (C40).** Anyone can send USDG to the pool, and it is not counted: no price moves and no share is
  minted. `bookTransfer()` counts it, for all shares alike, queued ones included. It is not a deposit: when others hold
  shares, they get their part of it. Because it gives nobody a new claim, it is allowed while markets are live and while
  deposits are frozen. Budgets in the markets and payouts still owed are never counted. It refuses while fewer than 1e6
  shares exist, because the 1,000 dead shares, which nobody owns, would take a real part of the money: deposit, then book.
  That order also keeps a stranger's gift out of the deposit's price; booked before it, the gift raises the price of a
  share, and `minShares` holds. Nothing in the middle of a payout can book: the call is `nonReentrant` with the pool's
  other calls.
- **Always leave at least 1,000,000 shares in the pool** (about 1 USDG at the opening price), also after a test deposit.
  "Deposit, then book" has one exception: after everybody has left by instant exits, the 0.25% exit fee belongs to the
  1,000 dead shares. Each of them is then expensive, a new deposit mints few shares, and it takes about 2.5 times the
  amount withdrawn before 1e6 shares exist again. Nothing is lost by it, but a plain transfer cannot be booked until then.
  With 1,000,000 shares left in, a booking always works. Whoever wants to leave completely uses the queue, which takes no
  fee; after that a deposit of 2 USDG is enough.

**The budget cap (C39).** One market may take up to 5% of the pool, and all live markets together at most 50%. The most a
market can lose is its budget, whatever the pool's size (M2 §3), so the cap decides how large the pool must be, not
whether it can pay: with the limits at 500 and 5,000, a pool lists a whole day while it holds at least 20 budgets and
twice what the day takes. A bad day can take up to half of such a pool. That is the team's own money here. It would not be right for a pool that takes other people's
money, which is why the limits of this version must not be used for one without a new decision.

**The new decision (2026-12-24, C44)**, for a pool that is open to others:

- budgets stay at 3 USDG a market, 9 USDG a day, as long as this version of the pool takes deposits from others;
- the whole pool holds 10,000 USDG at most when others deposit;
- the setting for all open markets is 2,000 bps. The hard caps of 5% and 50% stay in the code;
- larger budgets need a new pool. What a push can add to the price of a deposit grows with the budgets, about eight times a
  market's budget, and this version has no limit against it. A pool with larger budgets must refuse deposits while
  `navDeposit` is well above `navInstant`. The contract cannot be changed, so that means a new deployment.

### 8.2 A corporate action and a tie pay the opening prices (C41, C43)

**Why.** Ex-dates are public. The issuer changes the token's multiplier on the evening before, after that day was listed,
and from that second the contract refuses every trade (I16). Whoever pushed the prices a minute earlier was paid at the
pushed price: nobody could trade it back, and it stood through the whole void window. With the launch template and 140
USDG a market, one ordinary trader and one attacker (`test/DividendEve.t.sol`):

| USDG | Attacker | Ordinary trader | Pool |
|---|---|---|---|
| Averages, nobody pushes | 0 | +54.63 | −54.63 |
| Averages, a push a minute before the step | +615.35 | −243.75 | −371.59 |
| Opening prices, nobody pushes | 0 | −62.09 | +62.09 |
| Opening prices, the same push | −707.35 | −62.09 | +769.45 |

**The rule.** `MarketSettlement.voidFinal` stores `priorWad` as the void prices when the reason is `CORP_ACTION` or
`TIE_ZONE`. No trade moves those. Fees come back in full. So what an account gets on such a void depends on its own shares
and on nothing that anybody else does.

**Why a tie as well (C43).** A close within 0.5% of the strike voids the market, which is common: about one ABOVE market in
sixteen, and more often for a strike at the price. The average of the hour before the open decided what it paid. In a market
of 3 USDG one trader could hold that hour at 98% for 0.42 USDG in fees and spread, and with 10 shares on each side a tie then
paid that trader 9.81 instead of about 5, and the other side 0.20. The cost of a push grows with the market, but what it
moves grows with the positions of the others. Opening prices take the prize away: the push costs the same and moves nothing.

**The pool always gets its whole budget back.** The cost function is convex and the opening prices are its slope at the
start, so for any trades the buyers together have paid at least `Σ t_i × priorWad_i`, where `t_i` are the shares they hold.
The rounding goes the same way: `priorWad` sums to 1e18 exactly (`validateConfig`), the reserve rounds up by less than one
unit for each outcome, and every trade leaves at least one unit in the market. Claims round down, from the same stored
prices, and the fees come only from their own escrow, which nobody pulls from a void market. The reserve can be up to
`n − 1` units above the largest liability that the pool counted (`sumWorst`), as with every other void.

**Who pays instead.** Buyers who paid more than the opening price lose the difference, and the pool gains it. That is the
price of the rule for an honest late buyer. It also leaves one way to gain: when the price has moved, somebody who foresees
the step buys the side that trades under its opening price. In the test an ordinary trader had bought the likely side up
to 93%; the other gained 121.41 USDG at 140 a market, and 216.81 at 250. The trader loses the same 188.17 (336.02 at 250)
either way; what the other does not take goes to the pool. The cure for that is to list such a day after its step.

**What a tie at the opening prices means.**

- *A strike at the price*, which is the launch template: the opening price is about even, and so is the chance at a tie. Who
  bought dearer gets less back than they paid, who bought cheaper gets more, and the pool keeps the difference.
- *An early buyer who was right* loses the gain on a tie. Whoever bought at 0.50 and saw the price at 0.90 is paid about 0.50,
  not 0.90. Selling before the open keeps the gain.
- *The pool gains on average.* It never gets less than its budget on a tie, and it keeps what buyers paid above the opening
  prices. The team funds the pool, so the texts for traders must say what a tie pays.
- *A strike away from the price*, at ±1.5%: the opening price is about 0.31 or 0.69, while a stock that ended on the strike
  was an even chance. When the stock stands on such a strike before the open, the side with the higher opening price is worth
  a little more than its chance.
- *RANGE markets.* A tie on one edge voids the whole market, and a bucket that clearly lost is paid its opening price too.
  Late in the evening such a bucket can cost two cents and pay 0.31 on a tie. The other traders lose nothing by it, since
  each is paid for the own shares alone, and the pool keeps its budget: what the late buyer gains comes out of what earlier
  buyers paid above the opening prices. The launch has no RANGE market. Before a later template brings one back, this needs a
  decision.
- *The pool* gets its whole budget back on every tie, by the argument below. It paid up to its budget before.

**What still pays averages**, also on a day with a step:

- `GUARDIAN`: the averages over the whole life, frozen hours included (the same push gains 168 USDG when the guardian
  voids at 8:30 ET). The team funds the pool and must not be able to choose the opening prices, so this stays, and the
  guardian does not void a day after its step.
- `NO_PRICE` through `voidExpired`, which does not look at the multiplier (the push gains the full 615 USDG). One
  `settleClose` within two hours of the bell prevents it, anybody can send it, and the keeper does so at 16:05:01.
- `ORACLE_PAUSED` (615 USDG): when the issuer pauses the token's oracle before the open, the pause lasts until settlement,
  and no change of the multiplier has happened or is staged up to an hour after the bell. With such a change the reason is
  `CORP_ACTION`, because the oracle looks at the multiplier before the pause. In 30 recorded days no pause was seen in 720
  readings of twelve tokens, at listing and at settlement. It stays with the averages on purpose: a pause can also come
  after 9:30 ET, foreseen by nobody, and the opening prices would then cost an honest trader money for the pool's gain.
  Before the open the remedy is a prompt guardian void (`security/triage.md`, "Why a pause pays averages").
- `BAD_PRICE` and `STALE`: the feed's round at the bell is unusable. A `STALE` day can be seen coming. A round counts for
  24 hours and 15 minutes, so a feed that has written nothing since before 15:45 ET of the day before, and is still silent in
  the morning, will void the day unless it writes again. In the review's run the day voided `STALE` and a push took 2.58 USDG
  from the pool of one market. The remedy is a guardian void in the evening or the early morning, before a push weighs in the
  average of the whole life.

### 8.3 The smallest market is one share (C42)

**Why.** The team starts with 100 USDG in the pool and puts in more later. With the old least liquidity of 100 shares no
market opened under 70 USDG, which is 5% of a pool of 1,400. The launch has one market for each of NVDA, TSLA and PLTR, on
the price at listing, with 3 USDG each (M8 spec §8.1). Such a market has `b` of about 4 shares.

**What was checked for `b` from 1 share.**

- *Rounding.* `x` and `b` are WAD, so a base unit is still a millionth of a share. A buy costs one to two base units more
  than the exact price and a sale pays one to two less, at every size. Fees round up to at least one unit. The least trade,
  one base unit, costs three and pays nothing back.
- *Loss bound.* `b · ln(1 / p_min) ≤ budget` holds as before, so a market never costs more than its budget. What a price
  push costs, and what it can take from the pool, is in proportion to the budget. The tables of §8.2 hold with 3 / 140 of
  the amounts, because there the positions are in proportion too. What a push can take from other traders grows with their
  positions, whatever the budget (`security/triage.md`).
- *The pool.* Its limits are ratios. It lists while it holds 60 USDG (3 is then 5%). From 69 USDG it lists again after a day
  that cost all three budgets, and from 66 USDG nobody can stop the last stock by pushing the first two.
- *Fees of a few units.* The router's shares round down, to zero if need be, and the pool takes the rest.

**What a trader sees.** Prices move fast: two shares cost 1.12 USDG and move the price from even to 0.62, and 14 USDG push it
to 0.98. The quote shows the price before every trade.

**Larger markets work as before.** The suites run at both sizes: 2,000 USDG a market with a pool of 300,000, and 3 to 5 USDG
with a pool of 100. `test/SmallPool.t.sol` runs the launch as it is configured.

### 8.4 Everybody may deposit, up to a cap (C44)

**Who.** The team starts the pool with 100 USDG. `depositor`, the treasury, keeps its place: no limit, and the only one for
`bookTransfer`. Since the opening anybody else can deposit as well, by `deposit` or by a signed authorization that anybody
may relay. The contract does not know countries: the site and the API refuse blocked ones, a direct call does not pass them.

- **The cap** is held against `navDeposit`, the pool's best case, with the new deposit in it. Open trades raise that value,
  so they can only make the room smaller for an evening. One depositor can fill the cap alone. Over it: `DepositCapReached`.
- **Closed** is a cap of 0, as after the deployment: `NotDepositor`. The guardian closes at once (`closeDeposits`), the
  timelock opens. A proposal that sets the cap and still waits when the guardian closes opens deposits again when anybody
  executes it. So the guardian cancels it too.
- **A pool without a holder**, with no shares or only the 1,000 dead ones, takes the depositor's money first. If the team
  leaves and others stay, the pool goes on for them.
- **The price.** A deposit pays the best case of the open markets, an instant exit gets the worst case, the queue is paid
  only when no traded market is open, and nobody can deposit from 9:00 ET until the last traded sweep. So nobody comes in
  before a sweep that is known to be good, or leaves before one that is known to be bad, at the cost of the others. In and
  out again never pays. A late depositor shares in the evening's base fee, and in the day's risk. Whoever pushes prices
  makes a deposit dear for that moment, and gains by it when they hold shares themselves. So every surface sets `minShares`
  from `navInstant`, read together with `totalSupply` on chain at one block, right before the signature. `deposit` has no
  deadline: a quote that waits can be filled days later. A signed deposit gets a `validBefore` a few minutes ahead. Whoever
  calls the contract directly with `minShares = 0` has no protection: at today's budgets one deposit can lose about 71 USDG.
- **Getting out.** Nobody can stop withdrawals: not by closing deposits, not by pausing the listing, not in the deposit
  freeze. Only USDG's issuer can, by a pause or a freeze of the pool's address.
  - `withdrawInstant` pays at once, less 0.25%, from the free cash that the queue does not need. In the evening, between the
    last sweep and the next listing, it works for every holder outside the queue, all at the same time, down to the smallest.
  - While markets hold budgets it can fail: when others have queued so much that no free cash is left. The queue ranks
    first. Then the rest waits for the sweeps of that day; over a weekend that is until Monday evening. With 9 USDG in the
    markets this needs a queue of nearly the whole pool.
  - `requestWithdraw` takes 10 USDG or more by the worst case, `RequestTooSmall` below. The factory lists no day while a due
    request waits, and requests are paid strictly in order, so dust would hold up the listing and use the keeper's gas. There
    is no exception for a whole balance, which could be spread over many addresses. The cap bounds the number: 1,000 a day
    at 10,000 USDG. A higher cap raises it in proportion.
- **What a day can take.** The budgets, 9 USDG at the launch, whatever the pool's size. The hard caps stay at 5% a market
  and 50% for all, because 3 USDG are 3% of the first 100 and a lost cent would stop a pool that is held at 3%. The launch
  sets all open markets to 20% (`maxReservedBps` 2,000). That holds at the listing: a day is listed only if its budgets are
  a fifth of the pool or less. If others leave afterwards, the same 9 USDG fall on those who stay. The last holder with 20
  USDG could lose nearly half.
- **A freeze by USDG's issuer** of the router or of a traded market keeps that market from being swept. The queue, deposits
  and new listings then stop for as long as it lasts, and queued requests cannot be cancelled. Whoever is outside the queue
  can still leave at once. A later version should sweep on when the fee transfer is refused.
- **All stocks are listed together**, right after the evening's sweeps. If one is listed and traded and another only a day
  later, a request that is due by then blocks the second listing until the next sweep.
- **What the owner can change.** Budgets, limits within the hard caps, price feeds and the cap, one hour after a public
  proposal during the launch and 48 hours after it later. One hour is short for a depositor who does not watch. Every
  surface says so.
- **USDG sent by a plain transfer** can be seen before it is booked. Whoever deposits in between shares in it. The team never
  funds the pool that way. If it happened, deposits are closed first, and it is booked only if nobody came in.

### 8.5 Closari on Base (C45)

**Why a view.** Closari's contracts ask a stock token four things: `uiMultiplier`, `newUIMultiplier`, `effectiveAt` and
`oraclePaused`. The stock tokens on Base are B20 precompiles with the first three. Asked for the fourth they revert. The
pause is in Coinbase's oracle registry, for each token. `StockView` puts the four answers behind one address, and Closari
takes that address as the token. So no contract that holds money or decides a result has changed.

- **`StockView`** has the stock token and the registry from its creation and nothing that could change them. It writes
  nothing. Every read asks the hub before: `viewOf(token, registry)` has to be the view itself, or it reverts `NotFromHub`.
- **`StockViews`** makes one view for each token and registry, with CREATE2, so the address is known beforehand. Anybody may
  call `create`. It takes the beacon's place in `StockTokenAllowList`: `implementation()` answers its own address, and
  `VIEW_CODEHASH` is the code hash that the list asks for.
- **What `isGenuine` proves.** Only that a contract has the code of our hub's views. The token and the registry are in the
  view's storage, and any constructor can return a copy of that code over a storage of its own: with the real NVDAc and a
  registry of its maker's. The review of 2026-12-25 listed such a view and voided a day with it, in a test. Since then a view
  answers only when the hub names it, and a copy runs the same code, so it never answers: it cannot be listed, traded or
  settled. `setAsset` reads nothing of a view and still takes a forged one. So the proof is `viewOf(token, registry)`, and
  the deploy checks and the launch tools compare it before anybody signs `setAsset`.
- **What it does not prove.** Anybody can make a B20 token with the name, the symbol and the code hash of NVDAc, with
  Coinbase's account as its admin. The chain has no query that tells them apart. Only the timelock's entry in the
  allow-list makes a stock token one of Closari's, and people compare the token that they gave to `viewOf` before they
  sign it.
- **A read that fails reverts.** Trades stop. `settleClose` reverts, and after `SETTLE_WINDOW` anybody ends the day with
  `voidExpired` (`NO_PRICE`). Nothing is caught: a caught failure would have to become an answer, and whoever settles could
  cause one by sending too little gas.
- **Another registry one day.** The timelock sets it for new views (`setRegistry`). Existing views and the days listed
  with them keep theirs, so this reaches no live day. A registry without code is refused. The old registry may go on
  answering "not paused" for ever, so an old view does not fail by itself. The change is one batch of the timelock for all
  of it: `setRegistry`, `create`, `setAsset` for the old view with `listed` false and for the new one with `listed` true.
  Both listed on one day would take the budget of the stock twice. The old view may already have days listed ahead, and
  anybody could list them for the new one. So before the batch is executed the guardian calls `setSkip(newView, day)` for
  each of them. The new view is a new token for the factory: its opening listing has no close of the day before, so the
  bound against that close (§8) does not apply to it.

**The multiplier.** It rose twice for NVDAc, on 2026-10-01 at 12:47 ET and on 2026-12-23 at 14:10 ET, at once, without a
schedule and without a pause. Both are NVIDIA's dividend payment days. The same happened to GOOGL on 2026-09-14 and
2026-12-14, both payment days of Alphabet, the second time 11 seconds after the open. TSLA, AMZN, INTC, MSTR and PLTR had
no change since their tokens exist. Not every payment day shows: one of another stock, in August 2026, left no change. The
guards see such a change, because they compare with the multiplier at the listing: before the halt trading stops, and in
the settling call the day voids `CORP_ACTION`.

**What the guards do not see.** They read the multiplier and the pause when somebody trades and in the settling call, and not
at the bell. A pause that is lifted, or a multiplier that is put back, before the settling call leaves no trace, and the day
settles on the round of that time. The feed answers the price times the multiplier, so Coinbase's keys can decide a
settlement price within a factor of 2, where the jump guard voids. That is accepted as trust in the issuer of the stock
token. The monitor reports every change between the listing and the settlement.

- The feed answers price times multiplier and takes the new one with its next round, 55 and 42 minutes later in NVDA's two
  cases, 61 and 2 minutes in GOOGL's. Closari never divides by a multiplier (I11), so that gap, 0.04% to 0.07%, stays inside
  the feed's own precision.
- **Days that are not listed.** A payment day voids, and it is public weeks before. Whoever knows it can buy the side that
  trades under its opening price. The pool gets its whole budget back on such a void; what is lost, other traders lose who
  paid more than the opening price, and no budget limits it. So the guardian skips a stock's dividend payment days
  (`setSkip`). The same for the day before a split and the split day: in the only split so far Coinbase paused the feed
  eleven minutes before the bell of the day before, which voids `ORACLE_PAUSED` at averages that can be pushed.

**USDC.** The coin is native USDC. The contracts keep the getter `USDG()` and the interface name `IUSDG`: a new name would
change the code of four contracts that did not need to change. Signed buys ask USDC for an ERC-1271 answer when the buyer's
account has code, so an EIP-7702 account or a smart wallet may need the plain `buy`.

**The chain.** Base makes five blocks a second, five with the same timestamp. No contract uses a block number, and prices
that stand only within one second count nothing in the averages. One transaction may use 16,777,216 gas; no transaction of
the launch needs a third of that (`security/triage.md`).

**A halt of the sequencer.** By Base's documented rule every block comes exactly 200 ms after its parent and no slot is left
out. So after a halt the chain goes on with old times and catches up, and for a while its clock is behind the real one.
Whether such blocks take transactions of users is not documented for Base. The OP Stack allows them within a drift limit. We
assume that they do, and nobody has proven it. Closari's times are the chain's, so then

- somebody can trade after the real open, with knowledge of it, while the chain's clock is before `haltTs`, and
- a feed's round that was written after the real bell can carry a time before it and count as the close.

That is accepted. The limit is the day's budgets, plus what other traders lose to those who know. The way out is
`guardianVoid`, which goes by the same clock: it works for as long as the chain's time is before `haltTs`
(`test_chainClockBehind_theGuardianCanStillVoid`). It pays the averages of the whole life. After a halt that reaches over the
open, the guardian voids the day's markets at once. While the chain catches up its clock may run faster than the real one, so
the signatures have to be ready before it goes on.

## 9. Contract changes

| File | Change |
|---|---|
| `SettlementOracle.sol` | Rewritten close path: `settleClose` (§4), `voidExpired`, `settleMarkets` with the band; open path removed; no `IPyth`; constructor `(factory, router, timelock)`. Constants: `SETTLE_DELAY = 300` (C31), `SETTLE_WINDOW = 7,200`, `MAX_BOUNTY = 5e6`, `CL_GAS = 200,000`, `JUMP_FACTOR = 2`. Removed: `CONF_MAX_BPS`, `CL_FRESH`, `CL_DIVERGE_BPS`, `IMPROVE_WINDOW`, `OPEN_WINDOW`. Storage per day: `CloseResult` plus `batchPaid` |
| `MarketFactory.sol` | `Params.pyth` removed; `listDay` non-payable with the §8 reference, which is the proxy's latest round and uses no multiplier (C15, C32); no listing in the last hour before the open or later (C35, C37), `haltTs = openTs` (C36), no listing while deposits are frozen (`SweepsPending`, C34) or while a budget has no room yet (C33); `DayInfo` changes (§10.2); template without `upDown`, `_setTemplate` requires a non-empty strike or edge list; skip reason 6; reason 5 never emitted; UP/DOWN never created |
| `LMSRMarket.sol` | `setOpenReference`, the open checkpoint and the `AwaitingOpen` pause removed. `checkpoints()` keeps its shape: `ts[1]` is always 0. The late-hour cap and `lateBought` removed (C36) |
| `HousePool.sol` | Fifth constructor argument `depositor`, the view `depositor()` and the error `NotDepositor` (C38); `bookTransfer()` with `TransferBooked`, `TooFewShares` and `MIN_SHARES_TO_BOOK` (C40); `MAX_BUDGET_BPS_CAP = 500` (C39) |
| `lib/MarketSettlement.sol` | `validateConfig` rejects `Kind.UPDOWN`; the UP/DOWN void window goes; `checkVoid` accepts from the oracle `TIE_ZONE, CORP_ACTION, ORACLE_PAUSED, NO_PRICE, BAD_PRICE, STALE` at or after `haltTs`, `GUARDIAN` from the factory before it, and rejects 0, 1, 2, 7 and anything above 10 (`BadReason`) |
| `StockTokenAllowList.sol` | New `Asset` (§10.4); `setAsset` checks (C16) |
| `lib/Constants.sol` | `HALT_BEFORE_CLOSE` and `LATE_HOUR` removed (C36). Adds `CL_STALE_MAX = 87_300`, `MIN_TIE_BAND_BPS = 25`, `MAX_TIE_BAND_BPS = 200` |
| `lib/PriceMath.sol` | Deleted. `to8`, `toTokenTerms` and `toTokenTermsConf` went with Pyth (no exponent or share-terms input left), and `rescale`, its last function, with C32. `check-multiplier.ts` allows no multiplier arithmetic in any file of `contracts/src` (I11) |
| `lib/StrikeMath.sol` | Unchanged |
| Remappings, `package.json`, vendored deps | `@pythnetwork` removed |
| Mocks | `MockPyth` and `MockPythUnique` deleted. A `MockProxy` with phases routes ids to `MockAggregator`s, can return zeros or revert for unknown rounds, can change phase, and can hide new rounds for a set time as an aggregator does from its SVR proxy (C31) |
| `DeployLocal.s.sol` | No Pyth; one `MockProxy` per token; the oracle without `pyth`; bounties 2 and 1 USDG; template per C13; `tieBandBps = 50` |
| Fork tests | Round location on the real SPY and NVDA proxies (kept from M3), the proxy shape on every launch proxy (`phaseAggregators(phaseId()) == aggregator()`, the aggregator's latest round and answer equal to the proxy's), and a listing against a real proxy at `latest` |

Sizes: `SettlementOracle` and `LMSRMarket` shrink; the 23,500 B gate on `LMSRMarket` stays. Gas for `settleClose`
(two proxy reads and three token reads for the latest round) and `listDay` is recorded in `security/triage.md`.

Tests to add or rewrite: the hint rules (latest round, middle round, round after the bell, round 0, wrong phase,
phase boundary with zeros and with a revert, current phase empty, stipend starvation `ClGasTooLow`); every guard and
the precedence order; the band at both inclusive boundaries for ABOVE and every RANGE edge; skip reason 6; the
listing reference guards; `setAsset` rejecting an aggregator address and a band out of range; bounties on price
and guard voids; `voidExpired`; I8, I14 and I18 in the oracle invariant suite with an adversarial settler that tries
every round id; a fuzz test that any hint other than the close round reverts; the Smoke and SettlementE2E tests on
the new path. Existing UP/DOWN tests are deleted, not skipped.

For the settle delay (C31): `C + 300` reverts `TooEarly` and `C + 301` settles; a round written at the bell and hidden
for 300 s is still missing from the proxy at `C + 1`, and at `C + 301` it settles while the round before it reverts
`BadRound`, inside one phase and across a phase change; a cutoff above 300 s settles the round before it, named as the
documented limit; a fuzz test that every cutoff up to `SETTLE_DELAY` gives the same close round; and an invariant
handler that hides new rounds behind such a cutoff and settles at the opening second. `MockAggregator` hides by the
cutoff only: it does not model the aggregator's `maxSyncIterations` cap (§4.1).

For the listing reference (C15, C32): with a good close on the day before, and the multiplier unchanged or changed (one
wei, a 1% step, 10:1, 1:10), the feed's latest round and its id; the bound by the previous close at both inclusive ends,
for an even and an odd close; no bound after any void reason the oracle gives a day, or a close without a price; a move beyond a
factor of 2 before the listing costs one day; a stale feed reverts `ReferenceStale` although the day before has a close,
and lists after a new round; a listed previous day that is not final blocks, an older one does not. The same guards are
in the shared vectors, in Solidity and TypeScript.

End to end, with the real pool, router, markets and oracle, each against the same trades listed from the right price, and
each with the same reference, strikes, day result, trader result and pool result: a listing the next morning after an
overnight move of 3%, 5% and 10% either way; a missed day (not listed, an early close, a guardian skip) with a fall of
3%, 5% and 10%; both days after a real move to 2.1 and to 0.45 times the price; a 10:1, a 3:2 and a 1:2 split.

For the time and the room of a listing (C33 to C37), with the real pool: 8:29:59 ET lists and 8:30:00 does not; with a cap for one day every try before the last sweep reverts `ReserveCapExceeded` and leaves no trace,
and the day then lists all seven markets; `QueueFirst` does the same, while `BudgetTooLarge` skips one market; with a
traded market unswept the next listing reverts `SweepsPending`, and deposits are open again two hours before the open, on two days in a row; an
untraded market, or a trade on the new day itself, holds nothing back; a day waiting for `voidExpired` holds back another
token until it is swept.

For the launch version (C36 to C39): `haltTs` equals the open, on a regular and on an early-close day; a day listed in the
last second that lists has its whole fee ramp and 60 minutes of void average; the last second before the open trades, and
from the open to the result every buy, sell and guardian void refuses while the day still settles at the bell; a pause
during the session voids at the averages of the hour before the open, and without one the last round settles; nobody but
the depositor deposits, directly or by signature, in the unit tests and in the pool campaign; a signed deposit relayed late
is bounded; fees, sweeps and plain transfers mint no shares; the budget cap refuses 501. A plain transfer (C40): booked by
the depositor alone, exact to the unit beside budgets and owed payouts, during the freeze and with a queue, refused
without shares and with nothing to book, refused from inside a payout (`test/HousePoolReentrancy.t.sol`), never lowering the
cash; the pool campaign checks after every step that the
pool's balance is its cash, what it owes and the gifts nobody has booked.

## 10. Interfaces

### 10.1 `ISettlementOracle` (new text)

```solidity
/// @notice One close result per (token, dayId), read from the asset's Chainlink proxy
///         (Chainlink settlement spec §4).
interface ISettlementOracle {
    enum VoidReason {
        NONE,
        CONF_WIDE, // retired: never emitted
        DIVERGENCE, // retired: never emitted
        TIE_ZONE,
        CORP_ACTION,
        ORACLE_PAUSED,
        NO_PRICE,
        NO_OPEN, // retired: never emitted
        BAD_PRICE,
        GUARDIAN,
        STALE
    }

    error NotListed(address token, uint32 dayId);
    error TooEarly();
    error TooLate();
    error AlreadyFinal();
    error NotFinal();
    error PhaseMismatch();
    error BadRound();
    error NotTimelock();
    error BountyTooHigh();

    struct CloseResult {
        int64 price8; // the close round's answer, token terms, 8 decimals; 0 when it is unusable or absent
        uint80 roundId; // the close round; 0 for NO_PRICE
        uint64 updatedAt; // the close round's updatedAt
        bool final_;
        VoidReason dayVoid;
    }

    event CloseSettled(
        address indexed token,
        uint32 indexed dayId,
        uint80 roundId,
        int256 answer,
        uint64 updatedAt,
        uint80 latestRoundId,
        VoidReason dayVoid
    );
    event DayFinal(address indexed token, uint32 indexed dayId, int64 price8, VoidReason dayVoid);
    event BountiesSet(uint96 closeBounty, uint96 batchBounty);

    /// @notice Permissionless. `roundId` must be the close round (spec §4.2); final at once.
    function settleClose(address token, uint32 dayId, uint80 roundId) external;
    /// @notice Permissionless. No close by closeTs + SETTLE_WINDOW: final as NO_PRICE, no bounty.
    function voidExpired(address token, uint32 dayId) external;
    function settleMarkets(address token, uint32 dayId, uint256 from, uint256 to) external;

    /// @notice onlyTimelock. Each amount ≤ 5 USDG (5e6).
    function setBounties(uint96 closeBounty, uint96 batchBounty) external;
    function bounties() external view returns (uint96 closeBounty, uint96 batchBounty);
    function closeResult(address token, uint32 dayId) external view returns (CloseResult memory);
}
```

`ClGasTooLow()` stays a contract-level error, as in M4.

### 10.2 `IMarketFactory`

- `DayInfo`: `bytes32 pythId` removed; adds `uint16 tieBandBps` and `uint80 refRoundId`. New order:
  `createdTs, openTs, closeTs, clFeed, tieBandBps, refRoundId, multiplierSnapshot, refPrice8, markets`.
- `event DayListed(address indexed token, uint32 indexed dayId, int64 refPrice8, uint80 refRoundId,
  uint256 multiplier, address[] markets)`.
- `event TemplateSet(int16[] strikeBps, int16[] edgeBps)`.
- `function listDay(address token, uint32 dayId) external returns (address[] memory markets)` (not payable).
- `function setTemplate(int16[] calldata strikeBps, int16[] calldata edgeBps) external` and
  `function template() external view returns (int16[] memory strikeBps, int16[] memory edgeBps)`.
- Errors removed: `ReferenceUpdateRequired()`, `InsufficientFee(uint256)`, `WrongFeed(bytes32)`,
  `ReferenceConfidenceTooWide()`. Added: `ReferenceStale(uint256 updatedAt)`. `BadReferencePrice()` now also covers
  the scale guard and the bound by the previous close (C15).
- Skip reasons (NatSpec): 5 retired; 6 = a RANGE inner bucket narrower than three tie bands. `Kind.UPDOWN` documented
  as reserved.

### 10.3 `ILMSRMarket`

- Removed: `setOpenReference(int64, uint64)`; errors `AwaitingOpen()`, `OpenAlreadySet()`, `NotUpDown()`.
- `Config` unchanged; `kind == UPDOWN` is a `BadConfig`. `checkpoints()` NatSpec: `ts[1]` is always 0 and `cum[1]`
  empty. `voidMarket` NatSpec lists the accepted reasons (§9).

### 10.4 `IStockTokenAllowList`

```solidity
struct Asset {
    address clFeed; // Chainlink proxy (token terms, 8 decimals); never an aggregator
    uint32 tickPrice8; // strike rounding tick, e.g. 50_000_000 = $0.50
    uint16 tieBandBps; // tie band, [25, 200]; snapshotted per listed day
    uint16 volBps; // close-to-close daily volatility, bps (M2 spec §3)
    uint96 budgetAbove; // per-market budget, USDG base units
    uint96 budgetRange;
    bool listed;
}
```

`setAsset` NatSpec: reverts unless `isGenuine(token)`, `tickPrice8 != 0`, `clFeed` has code,
`clFeed.decimals() == 8`, `clFeed` has the proxy shape (`phaseId()` and `aggregator()` non-zero,
`phaseAggregators(phaseId()) == aggregator()`; C16), `clFeed.latestRoundData()` answers with `answer > 0`,
`tieBandBps` is within the bounds, and, when listed, `volBps ∈ [25, 2000]`. It cannot tell a feed's standard proxy
from its SVR proxy (§4.1); the feed check (D10) does.

### 10.5 Interface change log entries

The implementing task copies these into the M1 spec's change log, unchanged, before the first interface edit.

#### 2026-12-21 — ISettlementOracle: Chainlink close round, no Pyth, no tiers, no opens

- Change: replaces `submitClose`, `finalizeClose`, `recordOpen`, `finalizeOpen`, `voidNoOpen` and `openResult` with
  `settleClose(address token, uint32 dayId, uint80 roundId)`; `PriceResult` and `Tier` become `CloseResult`
  (`price8`, `roundId`, `updatedAt`, `final_`, `dayVoid`); `closeResult` returns it; events `CloseSubmitted`,
  `CrossCheck`, `OpenRecorded` and `OpenFinal` are replaced by `CloseSettled`; `DayFinal` stays; `setBounties`,
  `bounties` and `BountiesSet` lose the open bounty; `VoidReason` appends `STALE` and retires `CONF_WIDE`,
  `DIVERGENCE` and `NO_OPEN` (values kept); errors `TierNotHigher`, `WrongFeed`, `InsufficientFee`,
  `NoUpDownMarket` and `BadOpen` are removed. Every function is non-payable.
- Why: the user chose Chainlink as the only settlement source on 2026-12-21 (Chainlink settlement spec C1). The
  close is the last proxy round at or before the bell, final at once; UP/DOWN is removed because a ±0.5% open makes
  it void too often (spec §5).
- Affects: M3 oracle and tests, M4 keeper (settle with a round hint; no opens, no finalise), M5a indexer and API
  (events, bundles, status), M5b settlement page, M6 settlement tools and rule text, M8 replay, deploy and launch
  check.

#### 2026-12-21 — IMarketFactory: Chainlink listing reference, tie band snapshot, template without UP/DOWN

- Change: `listDay(address token, uint32 dayId)` is non-payable and takes no price data; `DayInfo` drops `pythId`
  and adds `tieBandBps` and `refRoundId`; `DayListed` adds `refRoundId`; `setTemplate`, `template` and `TemplateSet`
  drop `upDown`; errors `ReferenceUpdateRequired`, `InsufficientFee`, `WrongFeed` and `ReferenceConfidenceTooWide`
  are removed and `ReferenceStale(uint256)` is added; skip reason 5 is retired and reason 6 (RANGE bucket narrower
  than three tie bands) is added; `Kind.UPDOWN` is reserved and never listed.
- Why: the bootstrap reference comes from the proxy's latest round with staleness and scale guards; the band is
  snapshotted so a timelock change never moves a listed day (I17) (spec §6, §8).
- Affects: M4 keeper (listing without a reference fetch), M5a indexer (`DayListed`, skips, `dayInfo`), M5b site and
  M6 tools (no UP/DOWN), M8 deploy, launch batch and manifest.

#### 2026-12-21 — ILMSRMarket: open reference removed

- Change: removes `setOpenReference(int64,uint64)` and the errors `AwaitingOpen`, `OpenAlreadySet` and `NotUpDown`;
  `checkpoints()` keeps its shape with `ts[1]` always 0; `Config.kind == UPDOWN` is rejected as `BadConfig`.
- Why: UP/DOWN markets are removed (spec §5).
- Affects: M3 oracle (no open push), M5a indexer (no open checkpoint), M5b and M6 (no UP/DOWN views).

#### 2026-12-21 — IStockTokenAllowList: Asset without Pyth, with a tie band

- Change: `Asset` drops `pythId` and `budgetUpDown` and adds `uint16 tieBandBps` (§10.4 order); `setAsset` also
  requires a live proxy answer (`latestRoundData().answer > 0`) and a band within [25, 200] bps.
- Why: no Pyth feed exists to map; the band is per feed because Chainlink sets the deviation threshold per feed; the
  live-answer check and the proxy-shape check (`phaseAggregators(phaseId()) == aggregator()`) reject an aggregator
  address; corrected 2026-12-21: the 4663 aggregators answer direct reads, so the shape check does the rejecting
  (spec §2, C16). No interface signature changes.
- Affects: M5a indexer (`AssetSet`), M8 manifest and launch batch.

#### 2026-12-22 — IMarketFactory.listDay and IStockTokenAllowList.setAsset: comments only

- Change: NatSpec only, no ABI change. `listDay`: a previous close is the reference only while the token's multiplier
  is the one that day was listed with; after a change the reference is the asset proxy's latest round. `setAsset`: the
  comment names the proxy-shape check (`phaseId()` and `aggregator()` non-zero, `phaseAggregators(phaseId())` equal to
  `aggregator()`), which the contract has made since M8s.
- Why: the reference rule was wrong after a share split. A stored close is a token price, which a split does not move;
  the factory restated it by the change of the multiplier, so after an N:1 split the reference was N times too high
  (Chainlink settlement spec §8, C32; found by the final review of M8s). The `setAsset` comment left out one of the
  checks (C16).
- Affects: M8a replay (a token-day listed after a multiplier change takes its reference from the feed, with that
  round's id in `refRoundId`), M8c launch check (each configured proxy must have the shape).

#### 2026-12-22 — IMarketFactory.listDay: comment only, one day back

- Change: NatSpec only, no ABI change. `listDay`: the stored close is the reference only when it is from the trading day
  directly before. In every other case the reference is the asset proxy's latest round. `PreviousDayNotFinal` is about
  that one day too: an older listed day that is not final no longer blocks a listing.
- Why: the factory skipped void and unlisted days and used a close up to 3 trading days old, although the feed had the
  right price. After a missed day with a 5% move, a trader who bought the obvious side of every market took the pool's
  budgets, and a real move beyond a factor of 2 voided the two following days as well (Chainlink settlement spec §8,
  C15; found by the review of the C32 change).
- Affects: M4 keeper (a listing after a day without a usable close needs a fresh round, `ReferenceStale` until then),
  M8a replay (the same token-days take their reference from the feed, with that round's id in `refRoundId`).

#### 2026-12-22 — IMarketFactory.listDay and DayInfo.refRoundId: comments only, the reference is always the feed's round

- Change: NatSpec only, no ABI change. Replaces the reference rule of the two entries before this one. `listDay`: the
  reference is always the asset proxy's latest round, with the guards as they were. The close of the trading day directly
  before only bounds it: when that day was listed and is not void, an answer below half or above twice its close reverts
  `BadReferencePrice`. `PreviousDayNotFinal` stays. `refRoundId` is the reference's round in every listing, never 0.
- Why: a listing can be hours late, and the close of the day before is then hours old. After an overnight move of 5% a
  trader who bought the obvious side of every market still took the pool's budgets (Chainlink settlement spec §8, C15).
  No multiplier is compared any more: a token price does not jump in a split (C32).
- Affects: M4 keeper (every listing needs a round at most 87,300 s old), M5a bundles and the verifier (`refRoundId` is
  never 0 on a day listed under this rule; no reader treats 0 in a special way), M5b and M6 texts that say the strikes
  are set around the previous close, M8a replay (the reference of a token-day is the latest round at its listing).

#### 2026-12-22 — IMarketFactory.listDay and MarketSkipped: comments only, when a day can be listed

- Change: NatSpec only, no ABI change to any interface. `listDay` refuses from the session's open on (`TooLate`; before,
  from 70 minutes before the close). It refuses while the pool's deposits are frozen, which is while a traded market of an
  earlier day is unswept: `SweepsPending`, an error declared in `MarketFactory` itself. A budget the pool refuses with
  `ReserveCapExceeded` or `QueueFirst` reverts the whole listing with the pool's own error; skip reason 3 is left for
  refusals that do not clear with a sweep or a queue run (`BudgetTooLarge`, a USDG freeze).
- Why: opening prices assume a full day of volatility, so a listing late in the session is worth 1,300 to 2,100 USDG per
  token-day to an informed lister. Whoever listed a day before the sweeps could fix it at one of seven markets, or keep
  deposits and the withdrawal queue closed day after day with one small trade (final review of M8s, N1 to N3; Chainlink
  settlement spec §8, C33 to C35).
- Affects: M4 keeper (cutoff at the open; `SweepsPending`, `ReserveCapExceeded` and `QueueFirst` are wait and try again),
  M7 §2 (the listing order is a gate on chain now), `DeployLocal` and the devnet reset (no day to list during a session),
  M8 seed rule (a seed for one day needs all sweeps before the next listing).

#### 2026-12-23 — ILMSRMarket, IMarketFactory, IHousePool: comments only, trading ends at the open and the team funds the pool

- Change: NatSpec only, no ABI change to any interface. `haltTs` is the session's open, 9:30 ET, on every day (before: 10
  minutes before the close). `listDay` refuses from one hour before the open on (`TooLate`; before: from the open on).
  `guardianVoid` is therefore possible only before the open. `LateHourCap` is retired: no trade happens in the last hour
  before the close, and the market no longer keeps `lateBought` (a getter of `LMSRMarket`, never in the interface). Only
  `HousePool.depositor()` may deposit; the view and the error `NotDepositor` are declared in `HousePool` itself. The hard
  cap of `maxBudgetBps` goes from 200 to 500.
- Why: the launch rules (Chainlink settlement spec §8.1, C36 to C39).
- Affects: M4 keeper (listing cutoff), M5a and M5b (halt texts, the state between 9:30 and the result, deposits), M6 (halt
  texts, deposit tools), M7 (who may deposit, the cap), M8 deploy (`HousePool`'s fifth constructor argument, limits), M8a
  replay (the halt).

#### 2026-12-23 — IMarketFactory.DayInfo.openTs: comment only

- Change: NatSpec only, no ABI change. The comment said `openTs` is for "display and calendar only". Since C36 it is every
  market's `haltTs`: trading ends then.
- Why: the comment was wrong after the entry before this one (review of the launch version).
- Affects: nobody; readers of the source.

#### 2026-12-23 — ILMSRMarket.voidMarket: a corporate action pays the opening prices

- Change: behaviour and NatSpec, no ABI change. `voidMarket(CORP_ACTION)` stores `priorWad` as the void prices instead of
  the averages of the hour before the halt. Fees are refunded as before, `Voided` and `finalInfo()` carry the prices as
  before, and every other reason pays what it paid.
- Why: ex-dates are public, and once the token shows its step nobody can trade. A price pushed just before the step stood
  through the whole window and was paid, by the pool and by other traders (audit of 2026-12-23, M-1; decided by the user
  the same day; Chainlink settlement spec §8.2, C41).
- Affects: M5a (it stores the emitted prices, no change), M5b and M6 texts that say that every void pays the average, M8a
  replay (the simulated payout of corporate-action days), M8 deploy (the code hash of `MarketSettlement`).

#### 2026-12-24 — Constants.B_MIN: the smallest market is one share

- Change: behaviour, no ABI change. `PriorMath.liquidity` and `MarketSettlement.validateConfig` take `b` from 1 share on; it
  was 100 shares. `IMarketFactory` is not touched. Its comment on skip reason 2 still says "outside [1e3, 1e6] shares". The
  lower bound there was wrong before this change too (100 since M2, 1 now). The next entry corrects it.
- Why: a launch pool of 100 USDG could not open a market (user decision of 2026-12-24; §8.3, C42).
- Affects: M4 keeper and M6 (smaller amounts, no new rule), M5a and M5b (prices that move far with a small trade), M8a replay
  (`B_MIN` in its settings), M8 deploy (the copied constant in the launch checks, the code hashes of `PriorMath` and
  `MarketSettlement`, the launch amounts).

#### 2026-12-24 — ILMSRMarket.voidMarket: a tie pays the opening prices; IMarketFactory: comment only

- Change: behaviour and NatSpec, no ABI change. `voidMarket(TIE_ZONE)` stores `priorWad` as the void prices, as
  `voidMarket(CORP_ACTION)` has done since 2026-12-23, instead of the averages of the hour before the halt. Fees are refunded
  as before, `Voided` and `finalInfo()` carry the prices as before, and every other reason pays what it paid. In
  `IMarketFactory` the comment on skip reason 2 now names the real bounds of `b`, 1 to 1e6 shares.
- Why: a tie is common, and in a small market one trader could hold the last hour's average at 98% for 0.42 USDG and be paid
  that price on a tie (review of the small-pool version, M-1; decided by the user on 2026-12-24; §8.2, C43).
- Affects: M5a (it stores the emitted prices, no change), M5b and M6 texts that say what a tie pays, M8a replay (the simulated
  payout of ties), M8 deploy (the code hash of `MarketSettlement`).

#### 2026-12-24 — HousePool: everybody may deposit up to a cap; IHousePool: comments only

- Change: behaviour and NatSpec, no change of `IHousePool`'s ABI. `deposit` and `depositWithAuthorization` take USDG from
  anybody while `HousePool.depositCap()` is not 0, the pool's value for deposits stays within the cap with the deposit in it,
  and somebody already holds shares. `depositor` stays without a limit. `requestWithdraw` refuses a request worth less than
  10 USDG. Declared in `HousePool` itself: `depositCap()`, `setDepositCap(uint256)` (timelock), `closeDeposits()` (the
  factory's guardian), the event `DepositCapSet`, the errors `DepositCapReached`, `RequestTooSmall` and `NotGuardian`, the
  constant `MIN_REQUEST`.
- Why: the user opens the pool to everybody from the launch on (decision of 2026-12-24; §8.4, C44). The minimum of a request
  keeps dust in the queue from blocking the listings.
- Affects: M4 keeper (requests of others in the queue), M5a (deposits and requests of others, the cap and its event), M5b and
  M6 (deposit, its limits and its warning), M8 deploy (the cap in the manifest, the code hashes of `HousePool` and
  `DeployMainnet`), M8a replay (nothing in the rules).

#### 2026-12-25 — Base: StockViews and StockView are new; no interface changes

- Change: two new contracts in `contracts/src/base/`. A `StockView` answers the four reads of `IStockToken` for
  one B20 stock token on Base: `uiMultiplier`, `newUIMultiplier` and `effectiveAt` from the token, `oraclePaused` from
  Coinbase's oracle registry. `StockViews` makes the views and stands where `StockTokenAllowList` expects its beacon. A view
  answers only when `StockViews.viewOf` names it, else it reverts `NotFromHub` (review of 2026-12-25). No
  existing contract, interface or signature changes, and the code hashes of the eleven contracts that a deploy creates stay.
- Why: Closari moves to Base (user decision of 2026-12-25). The stock tokens there have no `oraclePaused()` and no beacon
  proxy, so the existing reads would revert (§8.5, C45).
- Affects: M4 keeper, M5a, M5b and M6 (the token of a market is the view; `token()` of a view names the stock token), M8a
  replay (feeds of Base), M8 deploy (one more contract before the allow-list, the views after the deploy, chain 8453, USDC
  in the place of USDG).

#### 2026-12-26 — Copy: the settlement price is "usually within 0.5%", no longer "accurate to ±0.5%"

- Change: C24, §11.9 and the list of open risks (§16). No contract, interface or signature changes.
- Why: on Base's feeds 7 of 570 stock days of the six launch stocks were more than 0.5% from the exchange's closing print, the
  largest 1.37% (INTC on 2026-10-30: last round at 15:50:31 New York time). "Accurate to" promised too much.
- Affects: core's shared rule text, M5a, M5b and M6 copy.

## 11. Off-chain changes

### 11.1 Keeper (`apps/keeper`)

- **Close.** When the chain head's block time is past `C + SETTLE_DELAY` (C31) and the day is not final: find the close
  round with `findCloseRound(feed, C)` and send `settleClose(token, dayId, roundId)`. `findCloseRound` reads
  `latestRoundData`, binary-searches the current phase on `updatedAt` (rounds are ordered), and, when the phase's
  first round is after `C`, searches the previous phase, whose last round it finds by an exponential then binary
  search on round existence through the proxy (the old aggregator cannot be read directly). It returns null when
  nothing qualifies; the keeper then waits for `voidExpired` after `C + SETTLE_WINDOW`.
- **Removed:** the `prices` module, `PRICE_SOURCE`, `HERMES_URL`, `HERMES_API_KEY`, `HERMES_API_KEY_HEADER`, open
  jobs, `finalizeClose`, the listing retry on `ReferenceUpdateRequired`, `MOCK_DEFAULT_PRICE8`'s role as a Pyth base.
- **Listing.** Plans nothing from the day's open on (C35). `SweepsPending`, `ReserveCapExceeded` and `QueueFirst` are wait
  and try again, like `QueuePending` (C33, C34). So is a listing that fails while the asset's proxy refuses to be read
  (`FeedUnreadable`): no alert per try, and after five failures in a row the `stuck` alert.
- **Mock mode (anvil).** The keeper drives each `MockProxy`: a deterministic walk from the day's `refPrice8` (±2%),
  a round whenever the walk moves 0.5% and once at `C − 30 s`, so every devnet day has a close round.
- **Alerts:** "no `DayFinal` by `C + 420 s`", which is 120 s after settlement opens (C31), replaces "no tier A close by
  `C + 60 s`"; every day void with its reason; a `TIE_ZONE` share above 25% of a day's markets (up from 10%, reflecting
  §6.3); Hermes alerts removed.
- **Errors:** `BadRound` and `PhaseMismatch` are in the alert class (the hint logic disagrees with the contract);
  `TooEarly` stays benign; `ReferenceStale` is retry-later.
- `apps/hermes` (`@closari/hermes`) is deleted, with its tests, its CI and `test:ts` entries, and its infra
  references.

### 11.2 `@closari/core`

- `settlement/`: `closeRule` (the §4.1 selection over a list of rounds with phases), `guards` (§4.4 in order),
  `tieZone(S, edge, bandBps)` (exact bigint), `marketOutcome` for ABOVE and RANGE, the listing reference guards, and
  the timing constants `SETTLE_DELAY` and `SETTLE_WINDOW`, which a test compares with the contract source.
  A shared vector file is read by both `bun test` and a Foundry test, as `strikes.json` is today.
- `enums`: `VOID_REASONS` appends `STALE`; `TIERS` removed; `KINDS` keeps `UPDOWN` marked reserved;
  `SKIP_REASONS` marks 5 retired and adds 6 `RANGE_BUCKET_NARROW`.
- `proof/`: `accumulator.ts`, `guardians.ts`, `guardian-sets.json`, `mock.ts` and the guardian-set script are
  deleted; `chainlink.ts` holds the evidence types and `verifyBundle(bundle, reader?)` (§11.5).
- `units.ts` unchanged. The M8 `outcomeLabel` drops UP/DOWN.

### 11.3 Indexer and database

- Handlers for `CloseSettled` and the new `DayListed`, `TemplateSet` and `AssetSet` shapes. `CloseSubmitted`,
  `CrossCheck`, `OpenRecorded` and `OpenFinal` handlers are removed.
- Migration `0002`: drops `pyth_updates`, `cross_checks` and `settlement_submissions`; `settlements` loses `tier`,
  `conf8` and `publish_time` and gains `round_id`, `answer`, `updated_at` and `latest_round_id`; `listings` loses
  `pyth_id` and gains `tie_band_bps` and `ref_round_id`; `assets` loses `pyth_id` and gains `tie_band_bps`. A new
  `close_rounds` table holds the evidence rounds per (token, day). Grants follow M5a.
- On anvil the ticker comes from config, then `symbol()`, then the mock proxy's `description()` (M5a P2's `pythId`
  rule goes).

### 11.4 Proof bundles: Chainlink round evidence

Built when a day becomes final, rebuilt after a reorg touching it. Everything in it is public chain data, and anyone
can re-check it with an RPC; an archive RPC adds the settlement-block view.

```
{ token, ticker, dayId, date, clFeed, multiplierSnapshot, refPrice8, refRoundId, tieBandBps, closeTs,
  close: { final, dayVoid, price8, finalKind: "settled"|"expired", finalTx, finalBlock, settler,
           round: { roundId, phase, answer, startedAt, updatedAt, ageAtBellSec },
           after: { kind: "next", roundId, updatedAt }
                | { kind: "latest" }                          // the round was the latest at settlement
                | { kind: "phaseEnd", nextPhaseFirst: { roundId, updatedAt } | null },
           latestRoundIdAtSettle,
           guards: { corpAction, oraclePaused, answerOk, ageSec, staleMaxSec, jumpRatio, refPrice8 } },
  markets: [{ address, kind, edges8, tieZones8: [[lo, hi]], state, winner, voidReason, voidPricesWad,
              settlePrice8, recomputed: { state, winner, voidReason, matches } }],
  verification: { level, checks: { … }, verifier: "<core version>", rpc: "none"|"current"|"archive",
                  verifiedAtBlock } }
```

### 11.5 Verifier levels

| Level | Needs | Checks |
|---|---|---|
| 0 | the bundle | Event fields only: outcomes recomputed from the event's price; which round was chosen is not checked |
| 1 | the bundle | The round, the evidence after it and the guard values satisfy the close rule (§4.1 to §4.4) for the bundle's `closeTs`, phase and `refPrice8`; they match `CloseSettled`; every market outcome and tie zone recomputes. No network |
| 2 | any RPC | Level 1, plus `getRoundData` through the proxy, from current state, returns the same round, the same next round (or, for `latest`, a next round now written after the bell or none yet), and the same phase evidence. Rounds never change once written, so current state is enough |
| 3 | an archive RPC | Level 2, plus reads at the settlement block: `latestRoundData` as the oracle saw it, and the token's `uiMultiplier`, `newUIMultiplier`, `effectiveAt` and `oraclePaused`, so corporate-action and pause voids are recomputed instead of taken from the chain |

Rules added by the final review (2026-12-22):

- **A reader that cannot answer is not a failed check.** The reader's latest block is read once, before the chain
  checks. When the RPC does not answer, or its latest block is before `finalBlock`, no chain check runs: a node that
  lags answers zeros for rounds it has not seen, which would read as a false record. `rpc` stays `none`, a note says
  which of the two it was, and the level and `ok` are those of the record alone. The MCP server waits 5 seconds at most
  for the whole chain part; a read that has not answered by then counts as failed, never as absent.
- **A record without a market is refused** (level 0, malformed). The factory lists no day without an open market
  (`NoMarketsOpened`), and every market check passes on an empty list.
- **The markets are the record's word.** At every level a note says that the market list and the markets' on-chain
  states come from the record and were not read from the chain.
- **The token's flags are the record's word below level 3.** Whether a corporate action or a pause stood at the
  settlement is read only at level 3 (`archive.token`). On every settled record where that check did not run, a note
  says that both flags come from the record. A `CORP_ACTION` or `ORACLE_PAUSED` void below level 3 is worded as what
  the record says, by the level sentence, the recompute line and the MCP summary: a priced day relabelled as paused
  passes levels 1 and 2.
- **No match before a market is final.** Between `settleClose` and `settleMarkets` every market still trades. The
  texts then say "No market is final yet", and each market's cell "Not final yet".
- **An incomplete record** (the indexer could not build the day: no `close`, no `markets`) is shown with its reason,
  on the settlement page and by the MCP tool; nothing else of it is read.
- **Phase end.** At level 1 the record does not show whether the old phase had a later round before the bell. A note
  says so; level 2 reads that round.
- **Comparing two verifications** (a run in a browser or in the MCP server against the server's). They are compared up
  to the level this run could reach with what it read. A lower level here, a different `ok` or a different recompute
  disagrees. A higher level here, with both sides passing, agrees. A check that failed on the server above this run's
  reach is said as such, never as a match.

Level wording for the site (no banned word, no overstatement). The sentence depends on how the day ended and on whether
the checks passed, not on the level alone (amended by the final review, 2026-12-22; `levelText` in core):

| Level | Day or result | Sentence |
|---|---|---|
| 0 | no check ran | "Not checked. Only the settlement event was read; which Chainlink round was used is not checked." |
| 1 | settled at a price | "Rule-checked. The round in this record is the last Chainlink round written at or before the bell, its guards pass, and every outcome recomputes. This was checked on the record alone." |
| 1 | settled at a price, no market final yet | "Rule-checked. The round in this record is the last Chainlink round written at or before the bell, and its guards pass. No market is final yet. This was checked on the record alone." |
| 1 | voided by a guard | "Rule-checked. The round in this record is the last Chainlink round written at or before the bell. A guard refused that round, so the day is void and no outcome is computed from the price. This was checked on the record alone." |
| 1 | expired | "Rule-checked. Nobody settled the close in time, so there is no round, and every market of the day voids. This was checked on the record alone." |
| 2 | settled at a price | "Rule-checked against the chain. The same round and the round after it were read from the Chainlink feed by this browser." On the API's result: "by Closari's indexer." |
| 3 | settled at a price | "Checked at the settlement block. The feed and the token's state were read as they stood when the day settled." |
| 2, 3 | voided by a guard | The sentence of the level, then "A guard refused that round, so the day is void and no outcome is computed from the price." |
| 1, 2 | voided `CORP_ACTION` or `ORACLE_PAUSED` | Instead of "A guard refused …": "This record says that a corporate action voided the day, so no outcome is computed from the price. Only level 3 reads that from the chain." For a pause: "an oracle pause" |
| 0 | a check failed | "Checks failed. At least one check on this record did not pass, so what it says about the day is not confirmed." |
| 1 | a check failed | "Checks failed. This record passes every check on its own, but it does not match what this browser read from the Chainlink feed." |
| 2 | a check failed | "Checks failed. This record matches the rounds that this browser read from the Chainlink feed, but not the feed or the token as they stood when the day settled." |

The failed sentences name the indexer in the same way on the API's result. A day without a settlement price has no
outcome: the recompute line reads "Every market recomputed as void: matches the on-chain result", and on a guard-voided
day the Close panel calls the stored number the price of the refused round, never the settlement price. A recompute that
does not match reads "Recomputed price, void or outcome: differs from the on-chain result" on every day; the failed
checks say which of the three differs. Below level 3, a corporate-action or pause void reads "This record says that an
oracle pause voided the day, and every final market in it is void."

### 11.6 Monitor (indexer)

- **Settlement recompute** (critical, Backend §12 safety stop): every final day at level 2; level 3 when the
  primary RPC serves historical state, which M8 D32 requires on 4663.
- **Feed age** (warn): during the trading window, a listed asset's latest round older than 20 h.
- **Phase change** (warn): a proxy's phase id differs from the last seen value. The first rounds of a new aggregator
  may be mis-scaled; the jump guard and scale guard cover settlement and listing, and the alert asks an operator to
  look. The operator also runs the D10 feed check, which fails a proxy that the new aggregator treats as its SVR proxy
  (C31).
- **Access controller** (critical): a proxy's `accessController()` becomes non-zero, which could stop the oracle
  reading it.
- **Step size** (warn): a feed's median step over the last 5 trading days above 125% of its `tieBandBps` (P19),
  meaning the band no longer covers the feed's threshold.
- "Proof unverifiable" (level 0) stays a warn. "No tier A" is removed from the status page.

### 11.7 API (`apps/api`)

- `/v1/settlements/:ticker/:date` serves the §11.4 bundle with the server's verification.
- `/v1/status` per token for the last 5 trading days: final, close round age at the bell, day void, verification
  level and `verifyOk`, recompute match. Tier fields go.
- Market views: `tieBandBps` and each market's tie zone in token terms with the share equivalent; UP/DOWN removed.
- `copy/rules.ts`: the §11.9 text.

### 11.8 Site and MCP

- **Settlement page** (`apps/site/src/app/Settlement.tsx`, `live/proof.ts`): the close round (id, phase, answer in
  token terms and the share equivalent, observed at, written at, age at the bell), the round after it, the guard
  values, the band, each market with its tie zone drawn around its edges, and the verification. "Check in this
  browser" runs level 1, and level 2 in live builds through the configured RPC; the note under it says what was and
  was not read. Paper and editorial surfaces (`Chapters.jsx`, `Editorial.jsx`, `MarketInstruments.jsx`,
  `stories.js`, `Terminal.jsx`, `Recovery.jsx`) drop UP/DOWN and every Pyth mention.
- **MCP** (`apps/mcp`): `closari_get_settlement` re-verifies locally at level 1, or level 2 when a chain config is
  present; outcome labels lose UP/DOWN; recovery info lists `settleClose(token, dayId, roundId)`, `voidExpired` and
  `settleMarkets` as the permissionless safety nets, with how to find the round id; `docs/keep-access-to-your-funds.md`
  follows.

### 11.9 Copy

The settlement price is always described as **"the Chainlink price at the bell, usually within 0.5% of the exchange's closing
print"**, with the largest gap measured so far: up to 1.37% on Base (570 stock days, INTC on 2026-10-30). The words
"official close" never describe it. Overview §14's word list applies unchanged.

Shared rule text (MCP tool descriptions, API copy, site footnote):

> Close means Closari's settlement price: the Chainlink price at the bell, usually within 0.5% of the exchange's closing
> print (up to 1.37% off on Base so far). It is the last
> Chainlink round for the stock token written at or before 16:00 ET (13:00 on early-close days), in stock-token
> terms; it is not the exchange's closing print. Trading ends at each market's haltTs, when the US market opens
> on that day (9:30 ET); the result follows after the close. The market is voided if a strike or range edge lies within 0.5% of the settlement price;
> if a split, dividend or other corporate action touches the stock token that day, or its price feed is paused; if the
> last round is more than about a day old, or is more than double or less than half the day's reference price; or if no
> usable round is recorded within two hours of the bell. A voided market pays every position at its void prices (its
> 60-minute average before the halt), not at cost. The guardian, which belongs to the same team that funds the pool, can also void a market before its trading ends. That is meant for an unscheduled exchange closure, but the contract does not check the reason. The void prices are then the average over the market's whole trading life.

The settlement page adds: "The feed writes a new round when the price moves 0.5%, or once a day. Between rounds the
market can move up to that much, which is why a market whose strike is that close is voided instead of decided."

## 12. The `uiMultiplier` question

**Method.** From a maintainer machine, a free public quote service served daily bars (6 months) and 1-minute bars
with extended hours (2026-11-22 to 12-19) for the 12 tickers. Each Chainlink round with a 1-minute bar at its
`startedAt` gives a ratio `answer / share price − 1`. The `uiMultiplier` values were read on 2026-12-20. The quote
data is not committed (its terms are not ours to republish); only these summaries are.

| Ticker | `uiMultiplier − 1` (bps) | Feed ÷ share − 1, median over regular-hours rounds (bps) | Rounds | Residual (bps) |
|---|---|---|---|---|
| NVDA | 18.8 | 17.1 (stepped from about 5 to 19 on 12-02) | 370 | −1.7 |
| TSLA | 0.0 | 0.4 | 238 | +0.4 |
| SPY | 39.8 | 17.8 before 12-18; 45 on 12-18, its ex-date | 33 | about +5 after the step |
| QQQ | 7.0 | 6.6 | 78 | −0.4 |
| AAPL | 10.9 | 11.1 | 74 | +0.2 |
| META | 10.7 | 7.8 (drifted from 4 to 13 in the window) | 206 | −2.9 |
| AMZN | 0.0 | 0.5 | 145 | +0.5 |
| MSFT | 17.4 | 17.2 | 118 | −0.2 |
| GOOGL | 7.3 | 4.3 | 132 | −3.0 |
| AMD | 0.0 | 0.1 | 498 | +0.1 |
| PLTR | 0.0 | 1.1 | 300 | +1.1 |
| MU | 1.8 | 1.8 | 508 | 0.0 |

**Result.** The feeds price the token: the answer is the share price times the token's `uiMultiplier`, and the bias
steps when the multiplier does (NVDA on 12-02, SPY on its 12-18 ex-date). After dividing by the multiplier the
residual is within ±3 bps on every ticker. Closari's strikes, references and results are in token terms already
(the allow-list's NatSpec has said "token terms, already multiplier-scaled" since M1), so **no correction is
applied** (C18). The share price shown on the site is the token price divided by the day's `multiplierSnapshot`,
display only, as before. A multiplier change during a listed day still voids it (`CORP_ACTION`, M3 rule). The listing
reference follows the same reasoning (C32): it is the feed's latest round, used as it is, whatever the multiplier did.

**Against official closes.** The last round at or before 16:00, against the official close times today's multiplier,
over 1,410 token-days: median |difference| 17 bps, 95th percentile 48, 99th 63, largest 76. 56 token-days exceed
50 bps; 24 of them are SPY, whose figure is inflated because its multiplier rose during the period and today's value
was used. Without SPY: 32 of 1,298 (2.5%), largest 74 bps. This is why the copy said "accurate to ±0.5%" until 2026-12-26 for the
price at the bell and never calls it the official close.

The measurement is done, so it is not a launch gate. The replay reports the residual whenever a share-price file is
supplied (§13.1).

## 13. M8 spec amendments

### 13.1 The replay (§6), rewritten

**What it answers.** (1) Does the code settle the way the published rule says: the TypeScript reference and the
Solidity contracts agree on every close round, guard, day void and market outcome (zero mismatches, hard gate).
(2) Are the parameters right: void rates per kind under the band, guard voids, how often the 9:30 price already
decides, and pool P&L under simulated trading.

**Data, all free:**

| Item | Per | Source | Needs |
|---|---|---|---|
| Sessions | day | `@closari/core` calendar | nothing |
| Every Chainlink round in the window and 3 days before it: id, answer, `startedAt`, `updatedAt` | feed | `getRoundData` through the proxy, batched with Multicall3 (proxy reads are open) | any 4663 RPC |
| Phase ids and boundaries | feed | proxy round ids | any 4663 RPC |
| Token `uiMultiplier`, `newUIMultiplier`, `effectiveAt`, `oraclePaused` at listing and at the settling block (the earliest block after `C + SETTLE_DELAY`) | token-day | `eth_call` at a historical block | archive RPC |
| Block for each timestamp | day | binary search on headers | any 4663 RPC |
| Price path for the trading simulation | token-day | the round series itself (a step path; between rounds the price is within one step) | nothing extra |
| Share closes, for the residual metric only | token-day | a team-supplied file | optional |

**Dataset.** `replay/datasets/<window-end>/`: `manifest.json`, `sessions.json`, `chainlink/<ticker>.jsonl`,
`tokens/<ticker>.jsonl`, `blocks.json`. No `pyth/` and no `paths/` directories. The synthetic generator plants: a
close round written seconds before the bell, one written seconds after it, a stale feed, a mis-scaled first round
of a new phase, a phase change after the bell (previous-phase close), a phase change before it, a tie at each edge
of both kinds and at the band's inclusive boundary, a corporate-action day, a day with no round before the bell.

**Layers.**

1. **TypeScript reference** (`apps/replay` on `@closari/core`): per token-day in order, the close round by rule,
   the guards, strikes from the §8 reference (the feed's latest round at the day's listing, C15) through core's strike
   reference, each market's outcome or void.
2. **Logic replay** (`contracts/test/ReplayLogic.t.sol`, no RPC): the real system with `MockProxy` fed the dataset's
   rounds and phases; lists each day, warps past `C + SETTLE_DELAY`, settles with the hint the keeper's
   `findCloseRound` would give, writes every result to `replay/out/`.
3. **Fork replay** (`contracts/test/fork/ReplayFork.t.sol`, archive RPC): deploys the system once on a 4663 fork,
   marks it persistent, and for each day rolls the fork to a block before the session to list against the real
   proxy and real token, then to the earliest block after `C + SETTLE_DELAY` to settle against the real proxy. It
   reproduces the chain state the oracle would have seen, token state included, with no mocked calls. Skips without
   `RPC_4663_ARCHIVE`.
4. **Comparison** (`bun run replay compare`): layers 1 to 3 field by field (round id, price, guards, day void,
   per-market outcome, void price inputs). Any difference fails.

**Report gates** (replacing the §6.6 table's Pyth rows):

| Metric | Gate |
|---|---|
| Token-days closed from a round (not `NO_PRICE`, `STALE` or `BAD_PRICE`) | ≥ 99% (the window measured 100%) |
| Day-void rate excluding corporate actions and tie zones, by reason | ≤ 3% |
| Tie-zone voids, ABOVE, share of markets | ≤ 8% for the production template, ≤ 10% for the launch template (M8 spec §6.6) |
| Tie-zone voids, RANGE, share of markets | ≤ 30% (measured 25%) |
| Solidity and TypeScript mismatches | 0 |
| Simulated pool loss above budget | none |
| Close round age at the bell, step sizes against the band, phase changes | reported |
| Residual against share × multiplier, when a share file is supplied | reported |
| Decided at the open, when trading ends (ABOVE ±1.5% and RANGE) | reported, for information (M9 H1, M8 spec §6.6) |
| Pool P&L per market by fee and budget; bounty and gas cost per day | reported |

**Missing data.** Without an archive RPC, token state is `unknown` and those token-days leave the corporate-action
metrics, and the fork replay skips; rounds are always collectable. The launch check still refuses an unmeasured gate.

### 13.2 D-rows that change

| Row | Was | Becomes |
|---|---|---|
| D8 | Outcome labels for ABOVE, RANGE and UP/DOWN | ABOVE and RANGE only; the vector file drops UP/DOWN |
| D10 | Pyth feed-id check against Hermes metadata | Chainlink feed check: for each asset, the proxy's `decimals() == 8`, `description()` names the ticker, `accessController() == 0`, the proxy shape (`phaseAggregators(phaseId()) == aggregator()`, both non-zero), the aggregator's latest round and answer equal to the proxy's (phase prefix removed; open direct reads are reported, not a failure), the proxy is not its aggregator's SVR proxy (its address is not in the aggregator's runtime code, read at the same block; C31), the latest answer passes the listing scale guard and fits `int64`, the latest answer is within a factor of 2 of the replay dataset's last close; failing it blocks launch |
| D11 | Real Pyth fixtures committed | Retired. Fork tests read the real proxies; a small committed round dump (public data) backs the offline core tests |
| D13 | Four layers including real Pyth bytes on a fork | §13.1 layers |
| D14 | Hermes or benchmarks for Pyth; Chainlink at current state; archive for token state | Chainlink rounds through the proxy with any RPC; archive for token state and the fork replay; no Hermes |
| D17 | "Decided by 15:50" for UP/DOWN and ±1% ABOVE | For ±1.5% ABOVE and RANGE; at the open since M9 H1 |
| D21 | Bounties close, batch, open | Close and batch; the template without UP/DOWN; `tieBandBps` per asset |
| D26 | Canary passes when every token-day settles at tier A | Passes when every token-day settles from a round with no void other than `TIE_ZONE` or `CORP_ACTION`, and no alert above warn |
| D41 | Keeper pre-4663 list includes Hermes items | Hermes items dropped (M4 §10 Hermes rows are void) |
| D51 | Chainlink cross-check kept at launch | Retired: Chainlink is the source |
| D53 | Nightly replay needs the Hermes key secret | Runs with the public RPC; token state when the archive secret exists |
| D54 | Listing after a void streak skips UP/DOWN | Retired (§8) |

### 13.3 Other M8 sections

- §1 and §16: "Interface changes: none expected" becomes "the Chainlink settlement change (this spec, §10)".
- §2 open release gates: the Pyth fixtures, level 3 accumulator, feed ids and the Hermes fork day are void.
- §5.5 becomes "Chainlink feed checks and the token pin" (D10 as amended); §5.6 drops UP/DOWN; §5.7's batch-bounty
  known issue is removed (no `voidNoOpen`).
- §7.6 drops the Hermes and D54 items.
- §8.1 manifest: assets carry `clFeed`, tick, `tieBandBps`, two budgets and `volBps` (no `pythId`); template has no
  UP/DOWN switch; bounties are close and batch. §8.2: no Pyth code check; each proxy passes the D10 checks. §8.4:
  `PostDeploy` asserts `CL_STALE_MAX`, `JUMP_FACTOR`, the band bounds, `SETTLE_DELAY` and `SETTLE_WINDOW` instead of
  `CONF_MAX_BPS` and `CL_DIVERGE_BPS`. §8.5: the dry run lists a day against a real proxy (no fixture needed). §8.7: the
  canary criterion per D26.
- §9 `known-issues.md`: drops the 120 s listing reference and the batch-bounty edge; adds the ±0.5% precision, the
  higher void rates (§6.3), a single source with no cross-check, the proxy owner's power to change aggregators, the
  `updatedAt` rule excluding rounds observed before the bell but written after it, and an SVR cutoff above the settle
  delay (§16).
- §10: `--offline` drops "real Pyth fixtures and feed-id confirmation" and adds the D10 check output; `--live` drops
  "Hermes answers" and adds the D10 checks live; §10.2 drops the Hermes key item.
- §12: "Pyth gates" becomes "Chainlink gates" (fork round location, proxy shape, a listing).
- §14: the Hermes key item is removed. §15: "Hermes access" and "Guardian-set rotation" risks are removed; §16 of
  this spec's risks are added.

### 13.4 Earlier specs superseded

The implementation plan adds a one-line "superseded by the Chainlink settlement design" note at each of: M3 §2 rows
on Hermes, open finality and bounties, §9 and §10; M4 §2 price-source rows, §3.1, §4.1 (`@closari/hermes`), §4.3,
§5.1, §5.2, §6.2's tier and Hermes alerts, §7's price variables, §10's Hermes items; M5a D23 to D25, P2's `pythId`
rule, P18, §6.6, §6.7; M5b §7; M6 §7 and D13. The M1 launch template line points to C13.

## 14. Migration and ordering

The contracts are undeployed and the external review has not started, so the change is made now, before the review
commit is pinned (M8 D2, D45).

**New sub-milestone M8s (settlement source)**, on `m8`, before the remaining M8a tasks:

| M8 work | Status during M8s |
|---|---|
| M8a Tasks 1 to 4 (baseline, static gate, coverage floors, release profile) | Done or finishing. Their tooling stays. After M8s, the Slither and Wake triage rows, coverage exceptions and the gas snapshot are refreshed for the changed files (the strict gates fail on stale rows by design) |
| M8a Task 5 (self-audit) | Continues for `HousePool`, `FeeRouter`, `ClsrToken`, `ClsrStaking`, `ExchangeCalendar`; pauses for `SettlementOracle`, `MarketFactory`, `LMSRMarket`, `StockTokenAllowList` and the libraries until M8s merges |
| M8a Tasks 6 and 7 (outcome labels) | Pause, so the label maps are edited once, after UP/DOWN goes |
| M8a Task 8 (token re-pin guard and Pyth feed-id check) | The re-pin guard continues; the feed-id half is replaced by the D10 Chainlink check, written in M8s |
| M8a Tasks 9 to 14 (replay, collectors, Pyth fixtures, server capture) | Pause; re-planned on §13.1 after M8s. The Pyth collectors and fixture capture are dropped |
| M8a Task 15 (release runs on the candidate commit) | After the re-planned replay |
| M8b | Items outside the keeper, indexer and API settlement code continue (library upgrades, RLS, snapshot reads, indexes, alert catalogue, proxies, backups, host model). The keeper's pre-4663 list waits for M8s. M8b merges after M8s |
| M8c | Unchanged order, last. `DeployMainnet` has no Pyth; the review package describes this design |

**Proposed task breakdown for the M8s plan:**

1. Change-log entries into the M1 spec; the four interfaces; `Constants`; `StockTokenAllowList`; `MockProxy` and
   phased `MockAggregator`; Pyth mocks and remappings removed; `abi:write`, `abi:freeze`, `abi:check`.
2. `SettlementOracle`: `settleClose` with the hint rules, guards, bounties, `voidExpired`, `settleMarkets` with the
   band; unit, fuzz and invariant tests (I8, I14, I18).
3. `MarketFactory`: Chainlink bootstrap reference with guards, `DayInfo` snapshot, template without UP/DOWN, skip
   reason 6; tests. (The final review removed the previous-close path: the reference is always the feed's latest round,
   C15, and no multiplier is compared, C32.)
4. `LMSRMarket` and `MarketSettlement`: UP/DOWN removal, reason checks; existing suites green; size and gas;
   `PriceMath` trimmed and `check-multiplier.ts` updated (`PriceMath` is deleted since C32).
5. `DeployLocal`, fork tests on the real proxies (round location, proxy shape, a listing), the D10 feed check
   script; triage, coverage exceptions and gas snapshot refreshed; Slither and Wake clean.
6. `@closari/core`: enums, settlement rules, shared vectors with Solidity, the round-evidence verifier (levels 0 to
   3), Pyth proof code and guardian sets deleted.
7. Keeper: `findCloseRound`, `settleClose`, mock rounds, alerts and error classes; `apps/hermes` deleted; e2e on
   anvil green.
8. Indexer and database: migration `0002`, handlers, bundles, monitor recompute and the new alerts; API settlements,
   status, market views and copy.
9. Site settlement page, level wording, paper surfaces and copy; MCP settlement tool, rule text, recovery info and
   the funds document; all copy checks green.
10. Docs: M8 amendments applied (§13), superseded notes (§13.4), `security/triage.md` and known issues, README;
    `bun run checks`, the full test suites and `abi:check` green; M8a re-plan for Tasks 5 to 15.

## 15. Tests (M8s acceptance)

| Area | Tests |
|---|---|
| Close rule | §9's list; the shared vectors pass in Solidity and TypeScript |
| Listing | Reference guards (stale, zero, above `int64`, below 20 ticks, above 1,000,000 ticks, beyond a factor of 2 of the previous close); listings hours after the close, after a missed or void day and after real moves, end to end (C15); splits end to end (C32); `refRoundId` snapshot; skip reason 6; the cutoff at the open, the freeze and the pool's room (C33 to C35) |
| Allow-list | Aggregator address rejected by the proxy-shape check; band bounds; decimals |
| Markets | UP/DOWN rejected at `validateConfig`; `checkVoid` reason table; void and claim suites unchanged on ABOVE and RANGE |
| Fork (4663) | Round location for SPY and NVDA on a past day; the proxy shape and the aggregator agreeing with its proxy; a listing at `latest` |
| Keeper | `findCloseRound` against a fake proxy: latest round, middle round, round after the bell, current phase empty, previous phase with zeros and with reverts, nothing before the bell; e2e day on anvil with mock rounds |
| Core verifier | Levels 0 to 3 on bundles from the e2e day; each tampered field (round, next round, phase evidence, guard value, band, edge) fails its named check; level 2 and 3 with a stub reader |
| Indexer and API | Migration up from M5a's schema; handlers; bundle shape; monitor alerts each fire and clear |
| Site and MCP | Level sentences; settlement page view model; rule text on every tool; copy checks |

## 16. Risks

- **An aggregator registered as a feed.** The 4663 aggregators answer direct reads, so an aggregator address answers
  `latestRoundData()` like its proxy. Registered as `clFeed`, its round ids would carry no phase (phase 0), so the
  close-round phase logic would see one aggregator only: once Chainlink moves the proxy to a new aggregator, the old
  one stops being written and every later day voids (`STALE`, or `NO_PRICE` when nothing settles), and the off-chain
  round search, which works in proxy phases, would not match the stored rounds. `setAsset` rejects it by the proxy
  shape (C16; `phaseId()` and `aggregator()` non-zero, `phaseAggregators(phaseId()) == aggregator()`), and the D10
  feed check repeats the test.
- **Precision.** The price is usually within 0.5% of the official close, and it is not that close. The gap to the
  official close exceeded 0.5% on 2.5% of token-days on the old chain (SPY excluded), at most 0.76%, and on Base for the six
  launch stocks on 7 of 570, at most 1.37%. A market can then resolve differently from the official close when its strike
  lies between the two; it did on none of the 474 stock days with a winner (`docs/measurements/2026-12-25-base-feeds.md`). Disclosed in the copy; precise settlement needs a new contract (C30).
- **More voids.** About 6% of ABOVE and 25% of RANGE markets void at the C13 template, and more with a strike at the price: 92
  of 566 markets of the six launch stocks on Base, 16.3% (`docs/measurements/2026-12-25-base-feeds.md`).
  Voids pay void prices, not cost. Since C36 the halt is hours before the bell. A tie is then not certain while the market trades, but it can be likely: with the stock on a
  strike at 9:29 ET the chance is about 13% to 17% for NVDA and 38% to 48% for SPY (a rough normal model, internal audit
  of 2026-12-23). Since C43 a tie pays the opening prices, so pushing the last hour's price wins nothing on one. What stays
  is an option for late buyers: when the price has moved away from its opening, the side that trades under its opening
  price is worth a little more than its chance, by the chance of a tie times the difference. That gain never comes out of
  the pool's budget, and nobody else's payout depends on it (§8.2). It is accepted for the launch stocks. SPY
  and QQQ must not be listed with a band of 0.5%. The replay's manipulator trader measures a push of the price itself against
  M3's `test_void_lastMinutePush_unprofitable`.
- **Single source.** With no cross-check, a wrong but plausible answer within a factor of 2 settles. The guards catch
  zero answers and scaling errors. They catch an outage only when the last round is more than 87,300 s old at the bell
  (`STALE`) or the proxy cannot be read (`NO_PRICE`): a feed that stops a few hours before the bell settles on its last
  round. The monitor cannot compare against a second on-chain source.
- **Feed operator control.** The proxy owner can switch aggregators (a new phase, possibly mis-scaled at first:
  covered by the jump and scale guards and the phase alert), set an access controller (reads would revert, every day
  would end `NO_PRICE`: a critical alert, and listings pause), or change the deviation threshold (the step-size alert
  and a timelocked band change, 48 h behind).
- **Heartbeat and schedule.** A feed that stops for more than about 24 h voids the day `STALE`. Feeds do not write
  from Friday 20:00 to Sunday 20:00 ET; no close falls in that gap, but a listing made in it can have to wait for Sunday
  evening (§8).
- **The feed across a split.** After a split the listing reference and the settlement both rest on the feed's own rounds
  being token prices at every moment (§12). The multiplier step of SOXX has been read on chain, but SOXX has no feed, so
  nobody has seen a feed's rounds across a split on 4663 yet. `listDay` refuses while the issuer pauses the oracle. If an
  issuer did not pause and the feed wrote a wrong round, a listing whose day before has a close would be refused beyond a
  factor of 2 (C15). The usual day after a split has no such close: the split day voids `CORP_ACTION`, or was refused
  `CorporateActionPending`. There only the scale guard would stand before a wrong reference. The earliest split of a
  listed token must be watched, and its rounds read before the next day is listed. An open assumption in
  `security/triage.md`.
- **Write delay.** A round observed before the bell and written after it does not count. One step at most.
- **Aggregator switch inside the settle window.** If the proxy owner switches aggregator inside
  `(C, C + SETTLE_WINDOW]` and the new aggregator already holds rounds at or before `C`, the close round depends on
  when the settlement lands: a settlement before the switch stores phase `P − 1`'s round; after the switch, old-phase
  hints revert `PhaseMismatch` and the stored price is phase `P`'s round. I18 as worded still holds (the result is a
  function of chain state at the settling block and the snapshot, never of the caller), but two settling blocks can
  store two different prices. A switch before settlement opens (`C + SETTLE_DELAY`) leaves no such choice: every
  settlement lands after it. Mitigated by the keeper settling as soon as settlement opens, five minutes after the
  bell, and by the phase-change alert (§11.6). Listed in `security/triage.md` as a known issue.
- **An SVR cutoff above the settle delay.** `SETTLE_DELAY` covers a cutoff up to 300 s, as long as fewer than the
  aggregator's `maxSyncIterations` newer rounds are still hidden (20 on NVDA's aggregator; §4.1, C31). If a new aggregator
  treated Closari's own proxy as its SVR proxy and its cutoff were above 300 s, a round written just before the bell
  would still be hidden at the earliest valid second, the round before it would settle, and the price would again
  depend on the second of the call. The second way past the limit is a shorter cutoff with 20 or more newer rounds
  still hidden: the proxy then shows an older round, or none, as its latest, that older round would settle, and the true
  close round would be refused. No launch feed is in that position: every configured proxy is a standard one and
  the cutoff is 1 s. The SVR proxy's address is fixed in the aggregator's code, so Closari's proxy can take that role
  only through a new aggregator. What would show it is the phase-change alert (§11.6) and the D10 feed check, which
  fails a proxy whose address is in its aggregator's code. A contract test states the cutoff limit. Listed in
  `security/triage.md` as a known issue.
- **Template and gates.** The new template and void gates are controller defaults fitted to one 117-day window; the
  replay on the launch window can move them through the timelock before launch.
- **Rework.** Reviewed M3 to M6 code changes shortly before the external review. The task breakdown keeps each
  surface in one task, and every existing suite must stay green.

## 17. Out of scope

- Settlement to the official close or any second source (a new oracle and factory deployment later).
- UP/DOWN markets in any form.
- Per-asset strike templates, and a band below the feed's deviation threshold.
- Chainlink Data Streams or any paid data service.
- Deploying, redeploying the devnet, or publishing anything.

## 18. Definition of done

1. §10's entries are in the M1 change log; the interfaces, `interfaces.lock.json` and core ABIs match; `abi:check`
   passes.
2. No Pyth or Hermes code, dependency, variable or copy remains outside historical specs.
3. §9's contract tests and §15's tests are green in CI; coverage gates and the static gate pass with refreshed
   triage; `LMSRMarket` stays under 23,500 B.
4. The keeper settles every anvil day from a mock round; the indexer builds level 1 bundles and level 2 against
   anvil; the site and MCP show the new settlement record and the §11.9 copy.
5. The M8 spec carries §13's amendments and the M8a plan is re-planned from Task 5 on.

## 19. Planning rows (M8s)

Readings made while planning M8s, where this spec was silent or did not match the code. Rows P3, P5, P8 and P10 carry
the corrections made while building and in the final review (settlement opens after `SETTLE_DELAY`, C31; the 4663
aggregators answer direct reads, §2; the keeper's mock mode is anvil-only).

| # | Topic | Adjustment |
|---|---|---|
| P1 | One switch task | Oracle, allow-list and factory interfaces change in one task: `DayInfo.pythId`, `PriceResult` and `Asset.pythId` couple them, so separate commits would not compile; the property suites and the market follow in their own tasks |
| P2 | TypeScript red window | The ABIs change with the contracts; each service surface is green again after its own task, and the last task runs the whole repository |
| P3 | `settleClose` order | `NotListed`, `TooEarly` (`now ≤ C + SETTLE_DELAY`), `TooLate` (`now > C + SETTLE_WINDOW`), `AlreadyFinal`, then the hint (`BadRound`, `PhaseMismatch`, `ClGasTooLow`) |
| P4 | Current-phase next round | A hint `r < a` passes only when round `r + 1` has `updatedAt > C`; an absent next round inside the current phase is `BadRound` |
| P5 | `setAsset` live answer | `latestRoundData()` in `try`; a revert or `answer ≤ 0` reverts `BadAsset()`; so does a feed without the proxy shape (C16 as corrected); a band outside [25, 200] also reverts `BadAsset()` |
| P6 | Default template | The factory constructor sets the C13 template; `_setTemplate` requires a non-empty strike or edge list |
| P7 | Skip reason 6 | Checked after the RANGE edges are compacted and before the market opens; only the RANGE market is skipped |
| P8 | `MockProxy` | Round ids `(phase << 64) \| aggregatorRound`; one `MockAggregator` per phase (open to direct reads, like the 4663 aggregators); a write to the next phase starts it; `push` appends a round; switches for a reverting proxy, an aggregator that reverts on unknown rounds, and an aggregator that hides new rounds for a set time (C31) |
| P9 | `refRoundId` | The proxy's latest round id at the listing, on every listed day; never 0 (C15) |
| P10 | Keeper mock mode | `MOCK_ROUNDS=true` replaces `PRICE_SOURCE=mock` and runs on chain 31337 only (the keeper warns on the deprecated `PRICE_SOURCE` and `HERMES_URL`); `MockRounds` replaces `MockSource`; tests force `NO_PRICE` with a reverting proxy, because a stale feed settles `STALE` instead of expiring |
| P11 | Database | `close_settlements` (event rows) beside `close_rounds` (evidence); `settlements` keeps `kind` (always 0) and drops the cross-check columns, `first_submit_ts` and `tx`; `assets` drops `budget_up_down`; `0002` empties the chain tables and the cursor so the indexer resyncs from `START_BLOCK`; schema version 3 |
| P12 | Shared copy | The §11.9 text, the settlement-page note and the level sentences live once in `@closari/core`; the API, MCP and site import them |
| P13 | Expired days | A `voidExpired` day carries no round and is checked at level 1 at most |
| P14 | D10 feed check | `bun run --cwd packages/core feed-check`, run in CI's fork job; the factor-of-2 item needs `--closes <file>` and is reported as not measured without it |
| P15 | Asset config | `config/assets.4663.json` drops `pythId` and `pythIdNote` and gains `"tieBandBps": 50` |
| P16 | Pyth fork tests and fixtures | Deleted with their `DEPENDENCIES.lock` entries (D11 retired); the chain probe no longer probes the Pyth contract |
| P17 | Anvil bounties and feeds | `DeployLocal` sets bounties 2 and 1 USDG and gives each mock feed one round at deploy time (NVDA $188.12, other tickers $100.00) |
| P18 | `jumpRatio` | `answer / refPrice8` as a decimal string with 4 decimals, display only; the check recomputes from the integers |
| P19 | Step alert | Fires above 125% of the band, not at the band. A feed's median step sits just above its deviation threshold by construction (50 to 54 bps on the 50 bps feeds, §2), so an alert at the band would fire on a healthy feed. A doubled threshold (100 bps) always passes 125%; one raised by less than a quarter may stay below it |
