# @closari/keeper

The Closari keeper (M4 spec `docs/superpowers/specs/2026-12-18-closari-m4-keeper-design.md`). It holds no role: everything it does, anyone can do. Each tick it reads the chain, plans the due actions and sends them one at a time:

1. closes: `settleClose(token, dayId, roundId)` as soon as settlement opens, more than 5 minutes (`SETTLE_DELAY`, 300 s) after the bell, with the close round found by a binary search through the asset's Chainlink proxy (`findCloseRound`; the previous phase when the current one opened after the bell); `voidExpired` when no round can be found by the end of the settle window; then `settleMarkets`;
2. `FeeRouter.distribute` for every resolved market with fees, then `sweep` (untraded markets first, traded last), then `HousePool.processQueue`;
3. `listDay` for the next day once the earlier days are finished (or 2.5 h after the previous close, with an alert, if the pool has room and no traded market is left to sweep); never in the last hour before that day's session opens, or later; early-close days only with `LIST_EARLY_CLOSE=true`;
4. pushes: its own `claimBounty`, `claimTreasury`, deferred LP payouts (`claimWithdrawal`) and trader claims (`claimMany`). They come last in a tick, after everything else is done: at most 1,000 accounts are asked in each, and the next tick goes on from there. A hot spare (`ACTION_DELAY_SECONDS` > 0) skips `claimWithdrawal`, `claimMany` and `claimTreasury`, and does everything else, `processQueue` included, once it has been plannable for that many seconds: while a matured withdrawal request waits, no day can be listed.

Without `TOKENS` the keeper works on every token that was ever in the allow-list's `AssetSet` logs. A token taken off the list gets no new day, but a day it already has is still settled or expired, swept and watched. A `TOKENS` list must therefore keep a delisted token until its last day is finished.

After a failure an action waits before it is tried again: up to 30 minutes, and up to 24 hours for a payout that the token refused. `settleClose` never waits longer than 2 minutes, and less towards the end of the settle window, because a day still unsettled when the window closes voids, price or not. A hot spare serves its `ACTION_DELAY_SECONDS` once per action, before its opening try, and then keeps the same waits. A failure of the RPC (an error of the node's own, no reply, no receipt in time) is a warning in the log and a retry. When the same action has failed like that 5 times in a row, the alert `action:<kind>:stuck:<token>:<day>` names it and the kind of the last failure; it repeats once an hour and ends (`alert resolved` in the log) when the action succeeds or is no longer due.

## One transaction at a time

The keeper signs each transaction itself, so it knows the hash and the nonce whatever the node answers, and it never has two nonces in flight:

- A transaction without a receipt after `TX_TIMEOUT_SECONDS` (120) ends the tick's sends. Each later tick checks whether its nonce is used. If not, the same call goes out again at the same nonce, with both fees raised by at least 12.5%. When the call would revert by then, because somebody else did the work, a transfer of nothing to the keeper itself uses the nonce up. The alert `txPending` fires after 60 seconds and ends when the nonce is used.
- `MAX_FEE_GWEI` is never passed. When it leaves no room for a replacement, or is below what the next block can ask, the alert `txFeeCap` fires and the keeper waits: nothing settles until fees fall or the cap is raised. Without `MAX_FEE_GWEI`, which only the live chain (Base, 8453) requires, there is no fixed limit on what a transaction may offer.
- When the answer to a send is lost, the next tick sends the same bytes again. A pending transaction that the keeper finds at start-up is left alone for the timeout and then cleared. So never run two keepers with one key: each would clear the other's transactions. A hot spare has its own key.

A tick starts no second action, and waits for no receipt, after 60 seconds, so tokens whose tries are slow to fail do not hold up the others: what is left waits for the next tick, where the days with fewer failed tries go ahead. One due action is taken in every tick, even when reading alone took longer than that. `processQueue` asks for as many requests, and `claimMany` for as many accounts, as fit 8 M gas (at most `MAX_QUEUE_ITEMS`, 150, and `CLAIM_CHUNK`, 100): Base takes no transaction with a gas limit above 16,777,216. A long queue goes on in further batches within the same tick.

The wallet keeps a reserve for settling, `MIN_BALANCE_WEI` (on the live chain by default a day of five stocks at `MAX_FEE_GWEI`: 0.05 ETH at 1 gwei). Below it the keeper sends only what settles, distributes, sweeps and lists, and the critical alert `balance` asks for more. Claims and other payments come after all of that in every tick, and one that could take the wallet below the reserve, at its full gas limit and the most it offers, is not sent. The keeper pays a trader's claim from 0.10 USDC on (`CLAIM_MIN`): a smaller one stays claimable by the trader, and an info line names it once. It also works off matured withdrawal requests down to half the reserve, because no day can be listed while one waits. A batch is only as large as the gas money above that half pays for at its full gas limit, so a long queue never takes what settling needs. As soon as the requests that wait would cost more than that (60,000 gas each, and 5 million for the evening), the critical alert `balance:queue` says so, hours before the evening in which they are paid. Give the wallet at least twice the reserve: 0.1 ETH with the default. A small launch sets a smaller one: with three markets a day, `MIN_BALANCE_WEI=500000000000000` (0.0005 ETH) and a wallet of 0.003 ETH, a day costs less than 0.0001 ETH at 0.02 gwei (`test/e2e/small.e2e.test.ts` measures it). A node takes a transaction only when the wallet holds its gas limit times the most it offers, which is twice the base fee: the largest one, a listing, has a limit of 1.24 M gas with one market a stock.

## RPCs and event logs

`RPC_URL_SECONDARY` names a second RPC (`RPC_URL_2` still works, with a warning). The keeper asks both for their chain id and their newest block, and gives them three seconds: once a minute while all is well and the primary's newest block is less than 10 seconds old, else in every tick. Everything in that tick then goes to the primary, and what it does not answer to the second one, except that one of them may be left alone:

- An RPC of another chain is never used. One that has been silent must name the chain id again before it is asked anything else.
- Of two that answer, the one whose block is more than 30 seconds older is left alone: a node that has stopped syncing answers everything, about a time that is over. A block more than a minute ahead of the wall clock counts for nothing.
- A silent one is left alone only while the other one's block is less than two minutes old. When the other one stands still, the silent one is asked, however long it takes.

`TX_RPC` (`primary`, the default, or `secondary`) says which of the two is asked before the other for everything about a transaction: the account's nonce, the send and the receipt. Base's largest free RPC answers a question for a transaction that it does not know with "Archive requests require a personal token" (HTTP 403, code -32602) instead of null. The keeper takes that for "unknown to this node" and asks the other one. It is still better to send through a node that says null: `--check` refuses one that does not, and names the setting.

When neither helps, the error is one that a node really gave, so that "insufficient funds" or a refused log page is acted on. The alerts `rpcDown` and `rpcHead` say that one of them has been silent, or 10 seconds or more behind, for three ticks.

Two critical alerts go by the wall clock, whatever the chain says: `headStale` when the newest block that either of them knows is more than two minutes old, and `keeperStalled` when no tick has succeeded on a current block for five minutes. The second one also fires when a tick never comes back. When the process itself is gone, the indexer's monitor notices (`lateSettlement`, `nextDayUnlisted`). On the live chain the keeper refuses to start without a second RPC, `START_BLOCK` and `MAX_FEE_GWEI`.

## Stocks

On Base each address that the factory lists is a view: a small contract of ours that answers for the stock token behind it. At the start the keeper looks up what stands behind each address of `TOKENS`, and refuses to start when one is not a view of a stock in core's `LAUNCH_STOCKS`. An address that the event logs name later is looked up too, and a strange one is never listed (`stockMismatch`). The keeper lists no market of a stock:

- for a day on core's list of days that are left out (`packages/core/src/calendar/left-out.ts`): dividend payment days, the eve of a split and the day of a split. Anybody else can list such a day, so the guardian has to skip it on the factory; the monitor asks for that (`daySkipNeeded`);
- after a change of the multiplier by more than half a percent, until the price feed has written a round: its last price still has the old multiplier in it.

The keeper learns of a changed multiplier from the stock token's own event and raises `multiplierChanged`. What happens to a day that was listed before is decided by the contracts at the settlement, not here.

## Logs

Requests for event logs name their addresses, at most `LOG_ADDRESSES_MAX` (10) at once, because Base's public RPCs refuse others. Event logs tell the keeper its tokens, the traders to pay and the payouts that were refused. When they cannot be read, the alert `logSyncFailed` fires after three failed reads, the keeper goes on settling the tokens it knows, and claims wait. After a restart it knows only the tokens in `TOKENS` until the logs are readable; without any token the alert `noTokens` fires every hour.

## Days that cannot be listed

A refused listing is tried again every ten minutes at the latest. What the refusal says about it:

- **The pool is too small** (`NoMarketsOpened`, or `ReserveCapExceeded` while no earlier day waits for its sweep): the critical alert `poolTooSmall:<day>` at the opening refusal, and hourly until the day is listed. Somebody has to top up the pool until one hour before the open.
- **The reference is old because the feeds rest** (`ReferenceStale` over a weekend or a holiday): one info line says when they write again, 20:00 ET on the evening before the session. Nobody is told more. An old reference at any other time counts as a failure.
- **Anything else** that fails five times in a row is the warn `action:listDay:stuck:<token>:<day>`.

A day can be listed until an hour before its session opens. When a token that should have had a day (on the allow-list since before that hour, not skipped, listing not paused) has none by then, the critical alert `dayNotListed:<token>:<day>` gives the last refusal and repeats every hour until the bell. `NoMarketsOpened` means that the pool is too small for any market: deposit, or lower the budgets.

A traded market that is not swept keeps the pool closed for every new day (`SweepsPending`). The keeper looks after the last five sessions of its tokens. The markets of the next day, which trade from the evening on, and those that somebody else listed for a stock that `TOKENS` leaves out are counted too, until two hours after their bell. When the pool counts more traded markets than all of these, the keeper goes back ten days per tick to `START_BLOCK`, over every token that was ever on the allow-list, also those that `TOKENS` leaves out, and then expires, settles and sweeps what it finds. A market that is still not swept three hours after its bell, or ten minutes after it was found, is named by the critical alert `marketNotSwept:<market>`. The traders of such an old day claim by themselves: the keeper pushes claims for recent days only.

## Days that wait for a dividend or split step

A day that is listed before such a step will be void, and whoever foresees that can trade just before the step at the cost of the others. So the keeper does not list a stock's day while a step is still to come: the token has a change pending that takes effect by an hour after the day's bell, or the day is on the list of known ex-days in `packages/core/src/calendar/steps.ts` and the token has not had its step since the bell before. It says so once, in an info line and in the warn `dayHeldBack:<token>:<day>`, and lists the day within a tick or two after the step. If the step has not come by an hour before the open, the day stays out, and that is no `dayNotListed`.

The token gives no notice of a dividend step, so the list is what counts: enter each ex-day with its source as soon as the company announces it, and deploy the keeper and the indexer with it. Anybody else can still list the day, so the guardian has to skip it too (`multiplierPending` in infra/README.md).

Run: `bun run keeper` with the environment from `infra/shared-host/keeper.env.example` (all settings: spec §7). Tests: `bun test apps/keeper/test/unit`; end to end on anvil (needs `anvil` and `forge`): `bun run keeper:e2e`.

On anvil set `MOCK_ROUNDS=true`: before it settles a day the keeper writes that day's rounds into the local `MockProxy` feeds (a walk within ±2% of the reference, a round per 0.5% step and the close round 30 s before the bell), and before a listing it gives a feed silent for 20 h a fresh round.
