// What the public pages say about putting money into the pool. The words are packages/core/src/pool-copy.ts's, for the
// launch's figures; these pages do not load core, and test/unit/pool-words.test.ts keeps the two equal.
import { dayBudget } from "./markets.js";

export const POOL_FUNDING =
  "The Closari team started the pool. While deposits are open, anybody outside the blocked countries can add to it, up to the cap.";
export const LOSE_ALL =
  "You can lose money, up to all of it. The pool takes the other side of every trade.";
export const SIMULATION =
  "In our simulation of 95 past trading days on Base (10 August to 23 December 2026) with NVDA, TSLA, AMZN, GOOGL, INTC and MSTR, 2 USDC a market and one skilled trader, the pool lost money on 71 of the 95 days, and on average 2.18 USDC a day.";
export const DAILY_USE =
  `The markets use up to ${dayBudget} USDC a day of the pool, whatever its size. The rest lies unused in the contracts and brings in nothing.`;
export const DAY_LIMIT = "The open markets together can use at most 20% of the pool.";
export const CHANGES =
  "With 1 hour of notice the team can raise the budgets, choose another price source and raise the exit fee to 1%. If the team's keys were stolen, up to 50% of the pool could be at risk in one day.";
export const ENTRY_COST =
  "A deposit can be worth less right after it is made, while trades are open, and is then often refused. The best time is after the day's settlement and before the next day's opening trade.";
export const SMALL_HOLDING =
  "Shares worth less than 10 USDC cannot be queued. When others have queued so much that the queue takes all of the free cash, whoever holds less has to wait until the evening's last settlement.";
export const CONTRACT_REVIEW = "The contracts have not had an external review yet.";
export const CLOSING =
  "The team can close deposits at once. Nobody at Closari can switch off withdrawals. An instant withdrawal needs free cash in the pool, and a queued one waits until the day's traded markets are settled. Circle, the issuer of USDC, can freeze the pool's address, pause USDC for everybody and replace USDC's contract code.";
export const FREEZE_RULE =
  "Once a market of the day has traded, deposits pause from 9:00 ET until the day's traded markets are settled.";
export const QUEUE_RULE =
  "A queued withdrawal has no fee and cannot be cancelled. It is paid, oldest first, when the day's traded markets are settled, or once 24 hours have passed and no traded market is open, as far as the pool's free cash covers it.";
export const MINIMUMS =
  "A deposit is at least 12 USDC. A queued withdrawal must be worth at least 10 USDC at the current value; whoever holds less leaves by the instant withdrawal, with its 0.25% fee.";
export const LAUNCH_CAP =
  "At launch the cap is 10,000 USDC for the whole pool, the team’s 100 USDC included. The pool page shows the cap in force and the room that is left.";
export const GUARDIAN_VOID =
  "The guardian, also the team, can void a market before trading ends; that can move money between traders and the pool.";
/** When a deposit works; the pool page says the same. */
export const BEST_TIME =
  "Deposits work best between the evening's settlement and the first trade of the next day. During trading they are often refused.";
/** Whose the guardian is, wherever its powers are named. */
export const GUARDIAN_TEAM =
  "The guardian belongs to the Closari team, which has its own money in the pool";
