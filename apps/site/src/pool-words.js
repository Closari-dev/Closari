// What the public pages say about putting money into the pool. The words are packages/core/src/pool-copy.ts's, for the
// launch's figures; these pages do not load core, and test/unit/pool-words.test.ts keeps the two equal.
export const POOL_FUNDING =
  "The Closari team started the pool. While deposits are open, anybody outside the blocked countries can add to it, up to the cap.";
export const LOSE_ALL =
  "You can lose money, up to all of it. The pool takes the other side of every trade.";
export const SIMULATION =
  "In our simulation of 30 past trading days with one skilled trader, the pool lost money on 20 of the 30 days, and on average.";
export const DAILY_USE =
  "The markets use up to 9 USDG a day of the pool, whatever its size. The rest lies unused in the contracts and brings in nothing. Raising the budgets raises the risk; that takes the timelock.";
export const CONTRACT_REVIEW = "The contracts have not had an external review yet.";
export const CLOSING =
  "The team can close deposits at once. Nobody at Closari can stop withdrawals.";
export const FREEZE_RULE =
  "Once a market of the day has traded, deposits pause from 9:00 ET until the day's traded markets are settled.";
export const QUEUE_RULE =
  "A queued withdrawal has no fee and cannot be cancelled. It is paid, oldest first, when the day's traded markets are settled, or once 24 hours have passed and no traded market is open, as far as the pool's free cash covers it.";
export const MINIMUMS =
  "A deposit is at least 5 USDG. A queued withdrawal must be worth at least 10 USDG at the current value; whoever holds less leaves by the instant withdrawal, with its 0.25% fee.";
export const LAUNCH_CAP =
  "At launch the cap is 10,000 USDG for the whole pool, the team’s 100 USDG included. The pool page shows the cap in force and the room that is left.";
/** Whose the guardian is, wherever its powers are named. */
export const GUARDIAN_TEAM =
  "The guardian belongs to the Closari team, which has its own money in the pool";
