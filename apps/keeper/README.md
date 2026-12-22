# @closari/keeper

The Closari keeper (M4 spec `docs/superpowers/specs/2026-12-18-closari-m4-keeper-design.md`). It holds no role: everything it does, anyone can do. Each tick it reads the chain, plans the due actions and sends them one at a time:

1. closes: `settleClose(token, dayId, roundId)` as soon as settlement opens, more than 5 minutes (`SETTLE_DELAY`, 300 s) after the bell, with the close round found by a binary search through the asset's Chainlink proxy (`findCloseRound`; the previous phase when the current one opened after the bell); `voidExpired` when no round can be found by the end of the settle window; then `settleMarkets`;
2. `FeeRouter.distribute` for every resolved market with fees, then `sweep` (untraded markets first, traded last), then `HousePool.processQueue`;
3. `listDay` for the next day once the earlier days are finished (or 2.5 h after the previous close, with an alert, if the pool has room and no traded market is left to sweep); never once that day's session has opened; early-close days only with `LIST_EARLY_CLOSE=true`;
4. pushes: its own `claimBounty`, `claimTreasury`, deferred LP payouts (`claimWithdrawal`) and trader claims (`claimMany`). A hot spare (`ACTION_DELAY_SECONDS` > 0) skips `processQueue`, `claimWithdrawal`, `claimMany` and `claimTreasury`, and acts on anything else only once it has been plannable for that many seconds.

Without `TOKENS` the keeper works on every token that was ever in the allow-list's `AssetSet` logs. A token taken off the list gets no new day, but a day it already has is still settled or expired, swept and watched. A `TOKENS` list must therefore keep a delisted token until its last day is finished.

After a failure an action waits before it is tried again: up to 30 minutes, and up to 24 hours for a payout that the token refused. `settleClose` never waits longer than 2 minutes, and less towards the end of the settle window, because a day still unsettled when the window closes voids, price or not. A hot spare serves its `ACTION_DELAY_SECONDS` once per action, before its opening try, and then keeps the same waits. A failure of the RPC (an error of the node's own, no reply, no receipt in time) is a warning in the log and a retry. When the same action has failed like that 5 times in a row, the alert `action:<kind>:stuck:<token>:<day>` names it and the kind of the last failure; it repeats once an hour and ends (`alert resolved` in the log) when the action succeeds or is no longer due.

## One transaction at a time

The keeper signs each transaction itself, so it knows the hash and the nonce whatever the node answers, and it never has two nonces in flight:

- A transaction without a receipt after `TX_TIMEOUT_SECONDS` (120) ends the tick's sends. Each later tick checks whether its nonce is used. If not, the same call goes out again at the same nonce, with both fees raised by at least 12.5%. When the call would revert by then, because somebody else did the work, a transfer of nothing to the keeper itself uses the nonce up. The alert `txPending` fires after 60 seconds and ends when the nonce is used.
- `MAX_FEE_GWEI` is never passed. When it leaves no room for a replacement, or is below what the next block can ask, the alert `txFeeCap` fires and the keeper waits: nothing settles until fees fall or the cap is raised. Without `MAX_FEE_GWEI`, which only chain 4663 requires, there is no fixed limit on what a transaction may offer.
- When the answer to a send is lost, the next tick sends the same bytes again. A pending transaction that the keeper finds at start-up is left alone for the timeout and then cleared. So never run two keepers with one key: each would clear the other's transactions. A hot spare has its own key.

A tick starts no action, and waits for no receipt, after 60 seconds, so tokens whose tries are slow to fail do not hold up the others: what is left waits for the next tick, where the days with fewer failed tries go ahead. `processQueue` asks for as many requests as fit 8 M gas (at most `MAX_QUEUE_ITEMS`, 150), and a long queue goes on in further batches within the same tick.

## RPCs and event logs

`RPC_URL_SECONDARY` names a second RPC (`RPC_URL_2` still works, with a warning). What the primary does not answer goes to the second one, reads and sends alike, and the primary is then left alone for 30 seconds. The alerts `rpcDown` and `rpcHead` say that one of them is silent or that their heads are more than 20 blocks apart. On chain 4663 the keeper refuses to start without a second RPC, `START_BLOCK` and `MAX_FEE_GWEI`.

Event logs tell the keeper its tokens, the traders to pay and the payouts that were refused. When they cannot be read, the alert `logSyncFailed` fires after three failed reads, the keeper goes on settling the tokens it knows, and claims wait. After a restart it knows only the tokens in `TOKENS` until the logs are readable; without any token the alert `noTokens` fires every hour.

## Days that cannot be listed

A day can be listed until its session opens. When a session opens without the day of a token that should have had one (on the allow-list since before the open, not skipped, listing not paused), the critical alert `dayNotListed:<token>:<day>` gives the last refusal and repeats every hour until the bell. `NoMarketsOpened` means that the pool is too small for any market: deposit, or lower the budgets.

A traded market that is not swept keeps the pool closed for every new day (`SweepsPending`). The keeper looks after the last five sessions of its tokens. When the pool counts a traded market that is not among them, the keeper goes back ten days per tick to `START_BLOCK`, over every token that was ever on the allow-list, also those that `TOKENS` leaves out, and then expires, settles and sweeps what it finds. A market that is still not swept three hours after its bell, or ten minutes after it was found, is named by the critical alert `marketNotSwept:<market>`. The traders of such an old day claim by themselves: the keeper pushes claims for recent days only.

Run: `bun run keeper` with the environment from `infra/shared-host/keeper.env.example` (all settings: spec §7). Tests: `bun test apps/keeper/test/unit`; end to end on anvil (needs `anvil` and `forge`): `bun run keeper:e2e`.

On anvil set `MOCK_ROUNDS=true`: before it settles a day the keeper writes that day's rounds into the local `MockProxy` feeds (a walk within ±2% of the reference, a round per 0.5% step and the close round 30 s before the bell), and before a listing it gives a feed silent for 20 h a fresh round.
