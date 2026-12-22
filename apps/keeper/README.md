# @closari/keeper

The Closari keeper (M4 spec `docs/superpowers/specs/2026-12-18-closari-m4-keeper-design.md`). It holds no role: everything it does, anyone can do. Each tick it reads the chain, plans the due actions and sends them one at a time:

1. closes: `settleClose(token, dayId, roundId)` as soon as settlement opens, more than 5 minutes (`SETTLE_DELAY`, 300 s) after the bell, with the close round found by a binary search through the asset's Chainlink proxy (`findCloseRound`; the previous phase when the current one opened after the bell); `voidExpired` when no round can be found by the end of the settle window; then `settleMarkets`;
2. `FeeRouter.distribute` for every resolved market with fees, then `sweep` (untraded markets first, traded last), then `HousePool.processQueue`;
3. `listDay` for the next day once the earlier days are finished (or 2.5 h after the previous close, with an alert, if the pool has room and no traded market is left to sweep); never once that day's session has opened; early-close days only with `LIST_EARLY_CLOSE=true`;
4. pushes: its own `claimBounty`, `claimTreasury`, deferred LP payouts (`claimWithdrawal`) and trader claims (`claimMany`). A hot spare (`ACTION_DELAY_SECONDS` > 0) skips `processQueue`, `claimWithdrawal`, `claimMany` and `claimTreasury`, and acts on anything else only once it has been plannable for that many seconds.

Without `TOKENS` the keeper works on every token that was ever in the allow-list's `AssetSet` logs. A token taken off the list gets no new day, but a day it already has is still settled or expired, swept and watched. A `TOKENS` list must therefore keep a delisted token until its last day is finished.

After a failure an action waits before it is tried again: up to 30 minutes, and up to 24 hours for a payout that the token refused. `settleClose` never waits longer than 2 minutes, and less towards the end of the settle window, because a day still unsettled when the window closes voids, price or not. A hot spare serves its `ACTION_DELAY_SECONDS` once per action, before its opening try, and then keeps the same waits. A failure of the RPC (an error of the node's own, no reply, no receipt in time) is a warning in the log and a retry. When the same action has failed like that 5 times in a row, the alert `action:<kind>:stuck` names it, its token and day, and the kind of the last failure; it repeats once an hour and ends (`alert resolved` in the log) when the action succeeds or is no longer due.

Run: `bun run keeper` with the environment from `infra/shared-host/keeper.env.example` (all settings: spec §7). Tests: `bun test apps/keeper/test/unit`; end to end on anvil (needs `anvil` and `forge`): `bun run keeper:e2e`.

On anvil set `MOCK_ROUNDS=true`: before it settles a day the keeper writes that day's rounds into the local `MockProxy` feeds (a walk within ±2% of the reference, a round per 0.5% step and the close round 30 s before the bell), and before a listing it gives a feed silent for 20 h a fresh round.
