/** `critical` and `warn` go to a webhook, each to its own when two are set; `info` is only logged and stored. */
export type Severity = "info" | "warn" | "critical";
/** The services that store alerts (`alerts.source`). The monitor runs inside the indexer. */
export type AlertSource = "indexer" | "monitor" | "api";
export type AlertRaiser = "keeper" | "testnet" | AlertSource;

type AlertInfo = {
  severity: Severity;
  raisedBy: readonly AlertRaiser[];
  /** What is true while the alert is open. */
  meaning: string;
  /** What an operator does about it, in one sentence. */
  action: string;
};

/** Every alert the services raise (M8 D36). A code has one severity, set here and never where it is raised. The table
 *  in infra/README.md is generated from this one: `bun run scripts/docs/alert-table.ts --write`. */
export const ALERT_CODES = {
  // Solvency and late trades: Backend §12 stops listing on any of these.
  i1: {
    severity: "critical",
    raisedBy: ["monitor"],
    meaning: "A trading market's cash is below its liability (I1).",
    action:
      "Have the guardian pause listing, then read the market's cash() and liability() on chain to confirm it.",
  },
  i2: {
    severity: "critical",
    raisedBy: ["monitor"],
    meaning: "A market's USDC balance does not cover its cash and fees (I2).",
    action:
      "Have the guardian pause listing, then compare the market's USDC balance with cash() and feeEscrow() on chain.",
  },
  lateTrade: {
    severity: "critical",
    raisedBy: ["keeper", "indexer"],
    meaning: "A trade was mined at or after its market's halt time (I7).",
    action:
      "Have the guardian pause listing, then compare the time of the trade's block with the market's haltTs.",
  },
  poolSolvency: {
    severity: "critical",
    raisedBy: ["monitor"],
    meaning:
      "The pool holds less USDC than its free cash plus the payouts it owes, or fewer LP shares than are queued.",
    action:
      "Have the guardian pause listing, then compare the pool's balances with freeCash, owedTotal and queuedShares on chain.",
  },

  poolUnbooked: {
    severity: "info",
    raisedBy: ["monitor"],
    meaning:
      "The pool holds more USDC than its books count, because somebody sent it by a plain transfer. No value moves until it is booked.",
    action:
      "If the team sent it, call bookTransfer() from the pool's depositor address; anything else can stay where it is.",
  },

  // Settlement.
  recomputeMismatch: {
    severity: "critical",
    raisedBy: ["monitor"],
    meaning:
      "A final close or a market outcome differs from the reference recompute of its settlement record.",
    action:
      "Have the guardian pause listing (a safety stop), then compare the day's record in /v1/settlements with the chain.",
  },
  dayVoidStop: {
    severity: "critical",
    raisedBy: ["monitor"],
    meaning:
      "Day voids were above 10% on each of the last 3 trading days (a safety stop). A tie does not count: it voids one market, not the stock's day.",
    action:
      "Have the guardian pause listing until the reasons of the void days are understood and fixed.",
  },
  voidLossStop: {
    severity: "critical",
    raisedBy: ["monitor"],
    meaning:
      "The pool lost more than 25% of the budgets of voided markets over the last 5 trading days (a safety stop).",
    action:
      "Have the guardian pause listing, then look for accounts that trade shortly before foreseeable voids.",
  },
  noDayFinal: {
    severity: "critical",
    raisedBy: ["keeper"],
    meaning:
      "A day has no result 7 minutes after the bell, 2 minutes after settlement opened. That holds up every stock: while a traded market of the day is open, the factory takes no new day from anybody. If nobody can settle it, the keeper goes on by itself two hours after the bell (18:00 ET, 15:00 on an early close): it voids the day (NO_PRICE), sweeps it and lists all stocks.",
    action:
      "If the keeper itself is at fault, call settleClose from any funded account within 2 hours of the bell; if the price feed is silent, tell the traders that the day will be void, and check after 18:05 ET that all stocks are listed.",
  },
  lateSettlement: {
    severity: "critical",
    raisedBy: ["monitor"],
    meaning: "The indexer sees no final close for a listed day 10 minutes after the bell.",
    action:
      "Check that the keeper runs and has gas, and if it cannot settle, call settleClose from any funded account within 2 hours of the bell.",
  },
  guardianVoid: {
    severity: "critical",
    raisedBy: ["monitor"],
    meaning:
      "The guardian multisig voided a market in the last 24 hours; the alert names the market and the hash of the reason.",
    action:
      "Compare the market and the hash with the void the team published, and if the team did not make it, treat the guardian's keys as stolen and replace them before the next listing.",
  },
  depositsClosed: {
    severity: "critical",
    raisedBy: ["monitor"],
    meaning:
      "Deposits into the pool were closed in the last 24 hours. The guardian can do that at once, without a proposal. Withdrawals are not touched.",
    action:
      "Check that the team did it, and look for a proposal in the timelock that sets the deposit cap, because it would open deposits again when it is executed; if the team did not do it, treat the guardian's keys as stolen.",
  },
  depositCapSet: {
    severity: "warn",
    raisedBy: ["monitor"],
    meaning:
      "The most that the pool may be worth with a new deposit was changed in the last 24 hours.",
    action:
      "Compare the cap in the alert with the proposal that the team signed, and close deposits with the guardian if it is another one.",
  },
  dayVoid: {
    severity: "warn",
    raisedBy: ["keeper"],
    meaning: "A token's day ended void, and with it all its markets; the alert names the reason.",
    action: "Check the reason against the feed, the token and the calendar of that day.",
  },
  dayVoids7d: {
    severity: "warn",
    raisedBy: ["monitor"],
    meaning:
      "More than 10% of the token-days of the last 7 trading days ended void. A tie does not count: it voids one market, not the stock's day.",
    action:
      "Review the reasons of the void days before 3 such days in a row raise the safety stop dayVoidStop.",
  },
  tieZone: {
    severity: "warn",
    raisedBy: ["keeper"],
    meaning:
      "Two or more of a stock's markets of one day, and more than a quarter of them, voided in their tie band.",
    action: "Review the token's strike distances if this happens on several days.",
  },
  proofUnverifiable: {
    severity: "warn",
    raisedBy: ["monitor"],
    meaning: "The settlement record of a day failed a check or could not be completed.",
    action:
      "Read the failed check in the day's /v1/settlements record and compare it with the chain; the indexer rebuilds a settled day's record by itself.",
  },
  proofLevelShortfall: {
    severity: "warn",
    raisedBy: ["monitor"],
    meaning:
      "A day's settlement record passed every check it ran but stopped below the expected level, because a read failed.",
    action:
      "Check the indexer's RPC and wait for the rebuilds; proofLevelStuck follows if they do not help.",
  },
  proofLevelStuck: {
    severity: "warn",
    raisedBy: ["indexer"],
    meaning:
      "A day's settlement record is still short after 8 rebuilds, and the indexer has stopped rebuilding it.",
    action:
      "Restart the indexer on an RPC that serves historical state, or run the SQL that the alert carries to queue the day again.",
  },
  proofLevelSameBlock: {
    severity: "info",
    raisedBy: ["monitor"],
    meaning:
      "A day's settlement record is final at level 2 with a note, because the settlement block itself changed the feed's latest round.",
    action: "Nothing is needed: the record is final and is not rebuilt.",
  },
  proofLevelSameBlockToken: {
    severity: "warn",
    raisedBy: ["monitor"],
    meaning:
      "A day's settlement record is final at level 2, because the settlement block itself changed the token's corporate-action or pause state: a void at the bell is not confirmed at level 3.",
    action:
      "Read the token's multiplier and pause state just before the settlement block and check that the day's outcome fits them.",
  },
  proofBuildFailing: {
    severity: "warn",
    raisedBy: ["indexer"],
    meaning: "A day's settlement record failed to build three times in a row.",
    action:
      "Read the error in the alert, which is usually an RPC that cannot serve the feed's rounds, and fix or replace that RPC.",
  },

  // Price feeds and tokens.
  feedUnreadable: {
    severity: "critical",
    raisedBy: ["monitor"],
    meaning:
      "A listed asset's Chainlink proxy reverts on latestRoundData, so its days cannot settle.",
    action:
      "Call latestRoundData on the proxy through another RPC, and while it reverts have the guardian skip the token's coming days.",
  },
  feedAccessController: {
    severity: "critical",
    raisedBy: ["monitor"],
    meaning:
      "A listed asset's Chainlink proxy has an access controller, so the oracle may no longer read it.",
    action:
      "Check that the oracle can still read the proxy, and if it cannot, have the guardian skip the token's coming days.",
  },
  feedPhaseChange: {
    severity: "critical",
    raisedBy: ["monitor"],
    meaning: "A listed asset's Chainlink proxy moved to a new aggregator within the last day.",
    action:
      "Check the new aggregator's earliest rounds and run the feed check (`bun run --cwd packages/core feed-check`) before the next bell.",
  },
  feedStale: {
    severity: "warn",
    raisedBy: ["monitor"],
    meaning: "During the session, a listed asset's feed has not written a round for 20 hours.",
    action:
      "Compare the feed's page at Chainlink with the market price, and have the guardian skip the token's next day if the feed has stopped.",
  },
  feedStepAboveBand: {
    severity: "warn",
    raisedBy: ["monitor"],
    meaning:
      "A feed's median step over the last 5 trading days is above 125% of the asset's tie band.",
    action:
      "Check the feed's deviation threshold at Chainlink, and widen the asset's tie band through the timelock if the threshold has changed.",
  },
  oraclePausedTrading: {
    severity: "critical",
    raisedBy: ["monitor"],
    meaning:
      "The price oracle of a stock token is paused before the end of trading, and the stock has markets. Nobody can trade in them while it is. If the pause lasts until the settlement, the day is void at the average prices of the hour before the open, and prices that somebody pushed just before the pause are paid. The alert names the markets.",
    action:
      'Have the guardian void this stock\'s markets within three hours of the pause, and before 9:30 ET at the latest (`bun run launch:batch --void <market>,<market> --reason "<text>"`), unless a dividend or split step has been applied: then no void.',
  },
  oraclePaused: {
    severity: "warn",
    raisedBy: ["monitor"],
    meaning:
      "The price oracle of a stock token is paused while a day of the stock is not settled, and no guardian void is called for: trading has ended, or a dividend or split step voids the day anyway.",
    action:
      "Watch whether the pause ends before the settlement, five minutes after the bell; if it does not, the day is void and every market pays its void prices.",
  },
  multiplierPending: {
    severity: "warn",
    raisedBy: ["monitor"],
    meaning:
      "A dividend or split step of a listed stock is ahead: the token has a change pending, or the day is on the list of known ex-days (packages/core/src/calendar/steps.ts). A day that is listed before the step will be void, and whoever foresees that can trade just before the step at the cost of the others. The alert says so again when the step has been applied and the day is still left out.",
    action:
      "Have the guardian skip the stock's day (`bun run launch:batch --skip <ticker> <day>`) before the bell of the trading day before, and open it again with `--unskip` after the step has been applied.",
  },
  multiplierChanged: {
    severity: "critical",
    raisedBy: ["monitor", "keeper"],
    meaning:
      "The multiplier of a stock token has changed since an unsettled day of the stock was listed. The issuer can do that at any time, in the middle of a session and without announcing it on the chain. Our contracts compare the multiplier with the one at the listing: trading in the day's markets stops, and the settlement treats the change as a corporate action. The alert ends when the day is settled.",
    action:
      "Look up on the stock token's page why the multiplier changed, tell the traders what happens to the day, and enter a payment or a split that was not on the list of days that are left out (packages/core/src/calendar/left-out.ts).",
  },
  stockTouched: {
    severity: "critical",
    raisedBy: ["monitor"],
    meaning:
      "The price of a listed stock was paused, or its multiplier was changed, after a day was listed and before it was settled; one alert for each such transaction, also for one that undoes another. The contracts read both only in the call that settles, so they do not see a change that was undone before, while the round with the closing price can carry it. The alert ends a day after the close, when the day is settled.",
    action:
      'Look up why it happened, and before 9:30 ET have the guardian void the day\'s markets (`bun run launch:batch --void <market>,<market> --reason "<text>"`) if the change was undone or will be before the settlement, for one that still stands then voids the day by itself; after 9:30 ET nobody can void, so compare the round with the closing price with other markets and tell the traders.',
  },
  multiplierStep: {
    severity: "info",
    raisedBy: ["monitor"],
    meaning:
      "The multiplier of a stock token has changed, and no unsettled day was listed before the change.",
    action: "Do nothing: later days are listed with the new multiplier.",
  },
  daySkipNeeded: {
    severity: "warn",
    raisedBy: ["monitor"],
    meaning:
      "A day of a listed stock is on the list of days that are left out (packages/core/src/calendar/left-out.ts): the company pays its dividend on it, or it is the eve or the day of a split. The keeper does not list it, but the factory still takes it from anybody, from the bell of the trading day before on. The alert comes every day, and every hour in the last day, until the factory shows the skip.",
    action:
      "Have the guardian skip the stock's day (`bun run launch:batch --skip <ticker> <day>`) before the time in the alert, or, if the day is listed already, tell the traders that it is expected to be void.",
  },
  leftOutOpen: {
    severity: "warn",
    raisedBy: ["monitor"],
    meaning:
      "The list of days that are left out has no date for something that will come, such as a company's next dividend payment. It is a reminder once a week for each stock, not a fault: companies name the day with their results. If it is missed, that day is listed, and it is void when the stock token takes the dividend in.",
    action:
      "Look at the company's newest results (the alert says where) whether it has named the day, enter it with its source in packages/core/src/calendar/left-out.ts, and deploy the keeper and the indexer.",
  },
  leftOutIncomplete: {
    severity: "warn",
    raisedBy: ["monitor"],
    meaning:
      "A stock token's multiplier changed, or its price was paused, on a day that is not on the list of days that are left out. So the list lacks something, and a day like this one could be listed again.",
    action:
      "Find out why it happened (the issuer's page and the company's news), enter such days in packages/core/src/calendar/left-out.ts, and deploy the keeper and the indexer with it.",
  },
  chainLate: {
    severity: "warn",
    raisedBy: ["monitor"],
    meaning:
      "The newest block of the chain is more than 10 seconds behind real time. Base leaves no block out, so after a halt it can run on time that is over, and trading hours and the close go by the chain's time.",
    action:
      "Look at the chain's status page and at a block explorer, and be ready for chainVeryLate.",
  },
  chainVeryLate: {
    severity: "critical",
    raisedBy: ["monitor"],
    meaning:
      "The newest block of the chain is a minute or more behind real time, or it is late over the end of trading (9:30 ET) or the close. While the chain is late at 9:30 ET people can still trade after the opening price is known. The API gives no quotes and no relays meanwhile, but anybody can trade on the chain.",
    action:
      'If it covers 9:30 ET, have the guardian void the open markets that the alert names (`bun run launch:batch --void <market>,<market> --reason "<text>"`), which works as long as the chain\'s time is before their halt.',
  },
  serverClock: {
    severity: "warn",
    raisedBy: ["monitor"],
    meaning:
      "This server's clock differs from real time, as the web servers of the RPCs name it, by more than 5 seconds. The chain itself may be on time.",
    action: "Check the time service of the host (`timedatectl`).",
  },
  stockTwice: {
    severity: "critical",
    raisedBy: ["monitor"],
    meaning:
      "The same stock token has markets under two addresses for one day, so a second view of it is on the allow-list. The pool then carries the stock's risk twice.",
    action:
      "Have the guardian pause listing, find out which address is the hub's view (`viewOf`), and take the other one off the allow-list through the timelock.",
  },
  stockMismatch: {
    severity: "critical",
    raisedBy: ["monitor", "keeper"],
    meaning:
      "An address on the allow-list does not stand for a stock that Closari knows, or for another one than its entry says, or it is not the view that Closari's own hub made: a look-alike can have the same code. The keeper does not list it.",
    action:
      "Compare the address with contracts/config/assets.8453.json and with core's LAUNCH_STOCKS, and have the guardian skip its days until it is clear what it is.",
  },
  calendar: {
    severity: "critical",
    raisedBy: ["keeper"],
    meaning: "The on-chain session of today or tomorrow differs from the NYSE table.",
    action:
      "Compare both with the NYSE calendar, then correct the on-chain calendar through the timelock or have the guardian skip the day.",
  },

  // The keeper's work.
  txPending: {
    severity: "critical",
    raisedBy: ["keeper"],
    meaning:
      "A keeper transaction has had no receipt for 60 seconds, and the keeper sends nothing else until its nonce is used.",
    action:
      "Look up the hash in the alert on both RPCs; the keeper replaces the transaction by itself, so step in only if the alert comes back after an hour.",
  },
  txFeeCap: {
    severity: "critical",
    raisedBy: ["keeper"],
    meaning:
      "MAX_FEE_GWEI is too low to send, or to replace a stuck transaction, so the keeper settles nothing.",
    action: "Raise MAX_FEE_GWEI in the keeper's env file and restart the keeper.",
  },
  noTokens: {
    severity: "critical",
    raisedBy: ["keeper"],
    meaning: "The keeper knows no token, neither from TOKENS nor from the allow-list's events.",
    action:
      "Set START_BLOCK to the block of the allow-list's earliest AssetSet or before it, or name the tokens in TOKENS, and restart the keeper.",
  },
  logSyncFailed: {
    severity: "warn",
    raisedBy: ["keeper"],
    meaning:
      "The keeper cannot read event logs: it goes on settling the tokens it knows, while trader claims and deferred payouts wait.",
    action:
      "Check the log limits and the status of the keeper's RPCs; the keeper reads on from where it stopped.",
  },
  rpcDown: {
    severity: "warn",
    raisedBy: ["keeper"],
    meaning:
      "One of the keeper's two RPCs has not answered for three ticks in a row, or it serves another chain and is not used.",
    action:
      "Check that RPC's status and key, because the keeper has nothing to fall back on until it answers again.",
  },
  action: {
    severity: "warn",
    raisedBy: ["keeper"],
    meaning:
      "A keeper action failed for a reason that waiting does not cure (the key ends in the error's name), or it failed five times in a row (the key ends in `stuck`).",
    action:
      "Top up the keeper's ETH for InsufficientFunds, check the RPC for a stuck action, and for any other error simulate the call by hand.",
  },
  reverted: {
    severity: "warn",
    raisedBy: ["keeper"],
    meaning: "A keeper transaction was mined and reverted.",
    action:
      "Look up the hash in the alert for the reason; the keeper tries the action again by itself.",
  },
  dayNotListed: {
    severity: "critical",
    raisedBy: ["keeper"],
    meaning:
      "A token's day was not listed in time and can no longer be listed: listing ends an hour before the open. The alert names the last refusal.",
    action:
      "Clear the cause of the refusal before the next session's listing; for NoMarketsOpened the pool is too small, so add USDC from the pool's depositor address, or lower the budgets.",
  },
  stepListEnds: {
    severity: "warn",
    raisedBy: ["monitor"],
    meaning:
      "The list of known ex-days was checked for a listed stock only until a day that is at most 14 days away. The alert comes once a day until the date is renewed.",
    action:
      "Look on the company's investor page for dividends and splits, enter each ex-day and the new `checkedUntil` date with its source in packages/core/src/calendar/steps.ts, and deploy the keeper and the indexer.",
  },
  stepListEnded: {
    severity: "critical",
    raisedBy: ["monitor"],
    meaning:
      "The day until which the ex-days of a listed stock were checked has passed, or was never entered. The keeper goes on listing the stock, and a dividend or split step would come without an alert. It comes once a day until the date is renewed.",
    action:
      "Look on the company's investor page for dividends and splits, enter each ex-day and the new `checkedUntil` date with its source in packages/core/src/calendar/steps.ts, and deploy the keeper and the indexer.",
  },
  dayHeldBack: {
    severity: "warn",
    raisedBy: ["keeper"],
    meaning:
      "The keeper does not list a stock's next day yet, because a dividend or split step of the stock is still to come, or because the multiplier has just changed by more than half a percent and the price feed has written no round since (the detail then has `changedAt`). It lists the day by itself after that. Anybody else can list it before.",
    action:
      "If the day is not skipped yet, have the guardian skip it now (`bun run launch:batch --skip <ticker> <day>`), which works as long as nobody has listed it, and open it again with `--unskip` after the step has been applied.",
  },
  poolTooSmall: {
    severity: "critical",
    raisedBy: ["keeper"],
    meaning:
      "The factory refuses to list a stock's next day because the pool has no room for its markets. Nothing that waits makes room, so that day opens without them.",
    action:
      "Top up the pool with the amount and the command that `bun run launch:pool` names (infra/runbook-launch.md) until one hour before the open; the keeper then lists within ten minutes.",
  },
  listingPaused: {
    severity: "warn",
    raisedBy: ["monitor"],
    meaning:
      "The guardian has paused listing, so the keeper lists no new day, and nextDayUnlisted says nothing meanwhile. Markets that are listed already go on.",
    action:
      "If the reason for the pause is gone, have the guardian resume listing at least an hour before the open, or that day has no markets.",
  },
  daySkipped: {
    severity: "warn",
    raisedBy: ["monitor"],
    meaning:
      "The guardian has skipped the next session of a listed stock, and the day is not on the list of days that are left out. The stock has no market on that day.",
    action:
      "If the skip was not meant, have the guardian take it back at least an hour before the open.",
  },
  nextDayUnlisted: {
    severity: "critical",
    raisedBy: ["monitor"],
    meaning:
      "The next session opens in less than 12 hours, or is open, and a listed token has no day in it: the keeper is gone, or it could not list.",
    action:
      "Check that the keeper runs and read its listDay lines; until an hour before the open anybody can call listDay(token, dayId) from a funded account.",
  },
  marketNotSwept: {
    severity: "critical",
    raisedBy: ["keeper"],
    meaning:
      "A traded market of an earlier day is not swept, and until it is the pool takes no new day (SweepsPending).",
    action:
      "Read the keeper's lines for the market in the alert, then simulate settleMarkets, distribute and sweep for it by hand to see what refuses.",
  },
  listForced: {
    severity: "warn",
    raisedBy: ["keeper"],
    meaning:
      "The keeper listed a day at the wait deadline while steps of an earlier day were pending.",
    action:
      "Find the pending steps named in the alert in the keeper's log and clear what holds them up.",
  },
  balance: {
    severity: "critical",
    raisedBy: ["keeper"],
    meaning:
      "The keeper's ETH is down to what it keeps for settling (MIN_BALANCE_WEI), or a claim would take it below that: it only settles, sweeps and lists, works off the withdrawal queue down to half of that, and pays nobody. With `empty` in the key it cannot pay for a transaction at all. With `queue` in the key, the waiting withdrawals will cost more than it has for them, and no day can be listed until they are paid.",
    action: "Send ETH for gas to the keeper's address.",
  },
  headStale: {
    severity: "critical",
    raisedBy: ["keeper"],
    meaning:
      "The newest block that the keeper's RPCs know is more than 2 minutes old: the nodes stand still, or the chain does.",
    action:
      "Compare the head with a block explorer, and point RPC_URL at another provider if only the keeper's nodes stand still.",
  },
  keeperStalled: {
    severity: "critical",
    raisedBy: ["keeper"],
    meaning:
      "For 5 minutes no tick of the keeper has succeeded on a current block, so nothing is settled, swept or listed.",
    action:
      "Read the keeper's latest error lines, check both RPCs, and restart the keeper; a day that nobody settles within 2 hours of the bell is void.",
  },

  // The pool.
  reserved: {
    severity: "warn",
    raisedBy: ["keeper"],
    meaning:
      "The keeper sees the markets reserve so much of the pool that after one worst day it could no longer list all of the next day's: more than RESERVED_ALERT_BPS of its worth, or without that setting the share that follows from the pool's own limit (a sixth at 20%, so a pool below 72 USDC with six markets of 2).",
    action:
      "Check that finished markets are swept, and if they are, top up the pool with the amount that `bun run launch:pool` names.",
  },
  poolReserve: {
    severity: "warn",
    raisedBy: ["monitor"],
    meaning:
      "The monitor sees the markets reserve so much of the pool that after one worst day it could no longer list all of the next day's: more than RESERVED_ALERT_BPS of its worth, or without that setting the share that follows from the pool's own limit (a sixth at 20%, so a pool below 72 USDC with six markets of 2).",
    action:
      "Check that finished markets are swept, and if they are, top up the pool with the amount that `bun run launch:pool` names.",
  },

  // RPC nodes.
  rpcHead: {
    severity: "warn",
    raisedBy: ["keeper"],
    meaning:
      "The heads of the keeper's two RPCs have been 10 seconds or more apart for three ticks; from 30 seconds on the keeper leaves the older one alone.",
    action:
      "Compare both with a block explorer and replace the RPC that lags or follows another branch.",
  },
  headGap: {
    severity: "warn",
    raisedBy: ["monitor"],
    meaning: "The heads of the indexer's two RPCs are more than 15 seconds apart.",
    action:
      "Compare both with a block explorer and replace the RPC that lags or follows another branch.",
  },
  secondaryRpcDown: {
    severity: "warn",
    raisedBy: ["monitor"],
    meaning: "The indexer's second RPC did not answer, so the head gap cannot be measured.",
    action: "Check the second RPC's address in the env file and its provider's status page.",
  },

  // Ingestion.
  noAssets: {
    severity: "critical",
    raisedBy: ["indexer"],
    meaning:
      "The catch-up found no AssetSet event since START_BLOCK, so the indexer knows no tokens.",
    action:
      "Set START_BLOCK to the deployment block and rebuild the tables with `bun run indexer -- --reset`.",
  },
  startBlockAfterAssets: {
    severity: "critical",
    raisedBy: ["indexer"],
    meaning: "A listed token never appeared in an AssetSet event since START_BLOCK.",
    action:
      "Set START_BLOCK to the deployment block and rebuild the tables with `bun run indexer -- --reset`.",
  },
  logsUnpageable: {
    severity: "critical",
    raisedBy: ["indexer"],
    meaning: "eth_getLogs keeps failing for a single block, and ingestion cannot get past it.",
    action:
      "Check the RPC provider's status and limits, and point RPC_URL at another provider if it still refuses the block.",
  },
  logDecodeFailed: {
    severity: "critical",
    raisedBy: ["indexer"],
    meaning:
      "This build cannot decode a log of a Closari contract, and ingestion cannot get past it.",
    action:
      "Check that the deployed contracts and the running build match, then deploy the indexer build that knows the log.",
  },
  reorgBeyondWindow: {
    severity: "critical",
    raisedBy: ["indexer"],
    meaning: "A reorg is deeper than REORG_WINDOW, and ingestion has stopped.",
    action:
      "Check the chain on another node, then run `bun run indexer -- --resync-from <block>`, which rewinds there and lifts the stop.",
  },
  reorgNearWindow: {
    severity: "warn",
    raisedBy: ["indexer"],
    meaning: "The indexer repaired a reorg at or below the lower edge of REORG_WINDOW.",
    action: "Check how deep reorgs get on the chain and raise REORG_WINDOW if this can repeat.",
  },
  readUnavailable: {
    severity: "warn",
    raisedBy: ["indexer"],
    meaning:
      "The RPC had no data for a read that belongs to an event, so the row is stored with a flag and without those fields.",
    action:
      "Point RPC_URL at a node that serves historical state, then run `bun run indexer -- --resync-from <block>` with the block in the alert.",
  },
  positionMismatch: {
    severity: "warn",
    raisedBy: ["indexer"],
    meaning: "An account's indexed shares differed from shares() on chain and were computed again.",
    action:
      "Compare the position in the API with shares() on chain, and rebuild the tables with `bun run indexer -- --reset` if they still differ.",
  },
  indexerLag: {
    severity: "warn",
    raisedBy: ["monitor"],
    meaning: "The indexer has been more than LAG_ALERT_BLOCKS behind the head for 2 minutes.",
    action: "Read the indexer's log for failed ticks or refused pages and check its RPC's limits.",
  },

  // The timelock (launch design §8.3).
  timelockProposed: {
    severity: "critical",
    raisedBy: ["monitor"],
    meaning:
      "A proposal of the timelock waits, and anyone can execute it from the time in the alert on.",
    action:
      "Compare its calls with a change the owner multisig announced, and have the owner or the guardian multisig cancel it before that time if they differ.",
  },
  timelockWatchReset: {
    severity: "critical",
    raisedBy: ["monitor"],
    meaning:
      "The stored position of the timelock watch was above the chain's head or no number, so the watch may have been blind. It starts again from START_BLOCK.",
    action:
      "Read the timelock's Proposed and Executed events since the last known proposal by hand, and find out who wrote the position, which only the indexer's database user can.",
  },
  timelockNoDelay: {
    severity: "critical",
    raisedBy: ["monitor"],
    meaning:
      "The timelock has no delay although the setup is over, so any change takes effect at once.",
    action:
      "Have the guardian pause listing, and have the owner multisig set the delay through the timelock now.",
  },
  timelockUnexecuted: {
    severity: "warn",
    raisedBy: ["monitor"],
    meaning:
      "The waiting time of a timelock proposal is over, and it is neither executed nor cancelled.",
    action:
      "Execute it if it is still wanted, or have the owner or the guardian multisig cancel it, because anyone can execute it at any time.",
  },
  timelockDelayShort: {
    severity: "warn",
    raisedBy: ["monitor"],
    meaning:
      "The timelock's delay is under 48 hours after the last day set for that in TIMELOCK_FINAL_DELAY_BY, or that day is not set.",
    action:
      "Have the owner multisig set the final delay through the timelock, or put the day from the launch manifest into the indexer's environment.",
  },

  // The public test network's price mirror. No real money depends on it.
  priceMirrorSilent: {
    severity: "warn",
    raisedBy: ["testnet"],
    meaning:
      "The real prices of the tokens in the alert have not reached the test network for 5 minutes, so its prices stand still.",
    action:
      "Read the mirror's log, and check that SOURCE_RPC_URL answers and that the test network makes blocks.",
  },
  priceMirrorLow: {
    severity: "warn",
    raisedBy: ["testnet"],
    meaning: "The price mirror's key has little test ETH left to write prices with.",
    action: "Send test ETH to the address in the alert.",
  },

  // The services themselves.
  monitorStale: {
    severity: "critical",
    raisedBy: ["api"],
    meaning:
      "The monitor has not completed a run for 5 minutes, so a missing monitor alert means nothing.",
    action:
      "Check that the indexer process runs, read its log for failed monitor jobs, and restart it.",
  },
  monitorCheckFailed: {
    severity: "warn",
    raisedBy: ["monitor"],
    meaning:
      "A monitor check failed three times in a row, so what it watches is not being watched.",
    action: "Read the error in the alert, which usually points at the RPC or the database.",
  },
  jobFailed: {
    severity: "warn",
    raisedBy: ["indexer"],
    meaning: "A periodic job of the indexer or its monitor failed three times in a row.",
    action: "Read the error in the alert, which usually points at the RPC or the database.",
  },
  tickFailed: {
    severity: "warn",
    raisedBy: ["keeper", "indexer"],
    meaning: "Three ticks in a row failed: the keeper or the indexer is getting no work done.",
    action:
      "Read the error in the alert, fix the RPC or the database it points at, and check that ticks pass again.",
  },

  // The API.
  relayAutoPaused: {
    severity: "warn",
    raisedBy: ["api"],
    meaning: "The API paused relaying by itself, because the relayer's balance is low.",
    action:
      "Fix the reason named in the alert, then run `bun run --cwd apps/api relay:resume`, which also resolves it.",
  },
  relayReverts: {
    severity: "warn",
    raisedBy: ["api"],
    meaning:
      "The last 5 relays all reverted, and they were of at least 3 accounts, so the cause is hardly one user. Relaying goes on within its daily gas budget.",
    action:
      "Look up the reverted transactions; if the cause is ours, run `bun run --cwd apps/api relay:pause` until it is fixed.",
  },
  relayFeeCap: {
    severity: "warn",
    raisedBy: ["api"],
    meaning: "MAX_FEE_GWEI is below the base fee, so relays are refused.",
    action: "Wait for fees to fall, or raise MAX_FEE_GWEI in the API's env file and restart it.",
  },
  usdgProbeFailed: {
    severity: "warn",
    raisedBy: ["api"],
    meaning: "The API could not tell whether USDC supports EIP-3009 and keeps the previous mode.",
    action: "Check the API's RPC if the alert stays open.",
  },
  usdgModeChanged: {
    severity: "warn",
    raisedBy: ["api"],
    meaning: "The way to sign USDC payments changed between EIP-3009 and Permit2.",
    action:
      "Check the USDC contract for an upgrade that explains the change and confirm the new mode fits it.",
  },
  streamListen: {
    severity: "warn",
    raisedBy: ["api"],
    meaning:
      "The stream's LISTEN connection to Postgres went silent, and the API is opening it again.",
    action: "Check Postgres and its connection limit if the alert stays open or comes back.",
  },
  streamCapacity: {
    severity: "warn",
    raisedBy: ["api"],
    meaning: "More than 80% of the allowed stream connections are in use.",
    action:
      "Look for one client that holds many connections in the proxy's log, and plan a second API instance if the load is real.",
  },
  proxyNoRealIp: {
    severity: "warn",
    raisedBy: ["api"],
    meaning: "A trusted proxy sent no X-Real-IP, so its clients share one rate-limit bucket.",
    action:
      "Set X-Real-IP in the proxy as infra/shared-host/nginx-closari-api.conf does, then restart the API.",
  },
} as const satisfies Record<string, AlertInfo>;

export type AlertCode = keyof typeof ALERT_CODES;
