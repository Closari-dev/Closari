// Every fixed user-facing string of the MCP server (spec §7, §8). Checked by scripts/checks/check-mcp-copy.ts.
import { poolCopy, settlement } from "@closari/core";
import type { ApiCode, McpCode } from "./api/client.ts";

/** Ends every tool description (spec §7; Backend §11 M6: the halt and void wording on every tool). */
export const RULE_TEXT: string = settlement.CLOSE_RULE_TEXT;

export const SERVER_INSTRUCTIONS =
  "Closari lists daily yes/no and range markets on where the stock tokens on Base close, priced by an automated market maker and settled in USDC. Trading in a day's markets ends when the US market opens on that day (9:30 ET); from then until the result after the close, shares can be neither sold nor claimed. These tools read markets, quote, and build trades and claims. This server never holds keys: build tools give typed data or transactions that the user's own wallet signs or sends. What they give was compared with the request; checked says for which chain, and whether the market was compared with Closari's factory. Amounts in tool inputs are whole units (shares or USDC, up to 6 decimals); amounts in data are base units (6 decimals), prices are WAD (18 decimals) and a price is the market's implied chance. New positions are refused from restricted jurisdictions; reading, selling and claiming stay open.";

export const MCP_MESSAGES: Record<McpCode, string> = {
  API_UNREACHABLE: "The Closari API could not be reached.",
  API_TIMEOUT: "The Closari API did not answer in time.",
  API_BAD_RESPONSE: "The Closari API sent a response this server does not understand.",
  ANSWER_REFUSED:
    "What the Closari API built is not what you asked for, so it is not handed on. There is nothing to sign or send.",
  BAD_INPUT: "The tool input is not valid.",
  INTERNAL: "Something went wrong in the MCP server.",
  CHAIN_UNAVAILABLE: "The chain could not be read through the configured RPC.",
  RECOVERY_UNSUPPORTED: "This tool needs the Closari API. Recovery mode covers exits only.",
  STAKING_NOT_OPEN:
    "Staking is not open yet: this version of the server knows no CLSR staking contract. If staking has opened since, update the server.",
  RECOVERY_EXITS_ONLY:
    "Recovery mode builds exits only: sells, claims, LP withdrawals and unstaking. New positions need the Closari API.",
  CHAIN_NOT_CONFIGURED: "This needs CLOSARI_RPC_URL and CLOSARI_FACTORY.",
};

/** SIMULATION_REVERTED from the chain itself (recovery mode); details.error holds the decoded revert name. */
export const CHAIN_REVERTED =
  "The contract would refuse this call at the current block; details.error names the reason.";

/** The tools that work in recovery mode (D34), in the order RECOVERY_UNSUPPORTED's hint lists them. */
export const RECOVERY_TOOLS = [
  "closari_get_positions",
  "closari_build_claim",
  "closari_build_lp_claim",
  "closari_build_lp_withdraw",
  "closari_build_unstake",
  "closari_build_trade (sells)",
  "closari_recovery_info",
] as const;

/** D35: a recovery-mode summary starts with this, then the reason when there is one. */
export const RECOVERY_PREFIX = "[recovery mode]";
/** D32: why auto mode moved to the chain. */
export const MODE_REASON_API_DOWN = "the Closari API could not be reached";
/** D32: auto mode skips the API for a while after it could not be reached. */
export const MODE_REASON_API_DOWN_RECENT = "the Closari API could not be reached recently";

export const GEO_OPEN_NOTE =
  "Reading, selling, claiming and LP withdrawals stay open. The contracts cannot be geofenced; this is a policy of this API.";
// One fallback for every relay refusal (D28); NEXT_STEPS.directAlt shares its tail.
const DIRECT_TAIL =
  "with mode direct and send its approve (when present) and then direct from the owner.";
const DIRECT_INSTEAD = `Build the trade again ${DIRECT_TAIL}`;

const APIKEY_USE =
  "Set the key as CLOSARI_API_KEY in the MCP client's config (stdio), or send it as Authorization: Bearer <key> to a hosted endpoint.";

export const RELAY_UNCERTAIN =
  "If this was a relay, check closari_get_intent_status before sending it again; a signed intent executes at most once. The relay may still land, so send the same intent and signature again if needed, never a direct trade for the same purpose.";

/** D26: M5a writes a relay row only after broadcast, so right after RELAY_DUPLICATE a relay still in flight reads as
 *  BUILT. The duplicate-relay path gives this step for BUILT instead of INTENT_NEXT.BUILT. */
export const RELAY_IN_PROGRESS =
  "A relay of this intent may be in progress; check closari_get_intent_status again shortly; do not send a direct trade.";

/** No tool here builds a deposit: what a depositor has to read and accept stands on the site's pool page. */
export const DEPOSIT_ON_SITE =
  "Deposits are made on the Closari site's pool page; no tool here builds one.";

/** What was compared before something was handed on (check.ts). */
export const CHECK_TEXT = {
  marketCompared: "compared with Closari's factory on the chain",
  marketNotCompared:
    "not compared with Closari's factory: this server has no connection to the chain, or it does not answer. Everything else was compared with your request. Check that the address is a Closari market from a source that you trust.",
} as const;

/** An earlier try can have reached the relay: only the status says that the intent was not executed. */
const STATUS_FIRST =
  "Ask closari_get_intent_status before you build the trade again, and build it only when that says";

export const ERROR_HINTS: Partial<Record<ApiCode | McpCode, string>> = {
  ANSWER_REFUSED:
    "details.check names what differs. Ask again once. If it happens again, do not use this API for signing or sending; sells, claims, LP withdrawals and unstaking work without it in recovery mode.",
  GEO_BLOCKED: `This applies to buys, relays and pool deposits from the caller's jurisdiction. ${GEO_OPEN_NOTE}`,
  RATE_LIMITED: `A free API key raises the limit: create one with closari_create_api_key. ${APIKEY_USE}`,
  RELAY_DISABLED: DIRECT_INSTEAD,
  RELAY_ACCOUNT_CAP: DIRECT_INSTEAD,
  RELAY_CONNECTION_CAP: DIRECT_INSTEAD,
  RELAY_GLOBAL_CAP: DIRECT_INSTEAD,
  RELAY_ORDER_TOO_SMALL: `The relayer takes no buy this small (minGross in the details is the least cost before the fee, in units of 0.000001 USDC). Build a larger trade, or this one again ${DIRECT_TAIL}`,
  MARKET_HALTED:
    "No trade is possible in this market any more, so do not build it again. closari_get_market gives the time of the close; after the result, closari_build_claim builds the claim.",
  USDG_MODE_CHANGED: `${STATUS_FIRST} MODE_CHANGED.`,
  INTENT_EXPIRED: `${STATUS_FIRST} EXPIRED.`,
  RELAY_OWNER_CONTRACT: `The owner address has code (a contract or an EIP-7702 wallet), so the relayer refuses it. ${DIRECT_INSTEAD}`,
  RELAY_GAS_LIMIT: `This trade needs more gas than the relayer allows. ${DIRECT_INSTEAD}`,
  RELAY_FEE_CAP:
    "The network fee is above the relayer's cap now. Try again later, or build the trade again with mode direct and send it from the owner.",
  RELAY_DUPLICATE:
    "Check closari_get_intent_status for this intent; do not send a direct trade for the same purpose.",
  WITHDRAW_REQUEST_TOO_SMALL:
    "Use kind instant: it takes any amount, less the exit fee. min and value in the details are in units of 0.000001 USDC.",
  SIMULATION_REVERTED:
    "Read error in the details. PriceOutOfBounds or TradeTooLarge: the trade is too large for this market, so make it smaller; maxShares, when given, is the largest one in units of 0.000001 shares. Slippage: the price has moved, so quote again.",
  RECOVERY_UNSUPPORTED: `The tools that work in recovery mode: ${RECOVERY_TOOLS.join(", ")}.`,
};

export type IntentStatus =
  | "BUILT"
  | "SENT"
  | "MINED"
  | "REVERTED"
  | "DROPPED"
  | "SUPERSEDED"
  | "MODE_CHANGED"
  | "EXPIRED"
  | "NOT_KNOWN_YET"
  | "UNKNOWN";

/** The next step of each intent status (spec §8a). */
export const INTENT_NEXT: Record<IntentStatus, string> = {
  MINED: "Nothing to do; closari_get_positions shows the shares.",
  SENT: "Wait and check again; do not build a new trade for the same purpose yet.",
  REVERTED:
    "Nothing was traded and the owner paid no gas. Never send this intent again: build a new trade (a new intent) if the market still trades.",
  SUPERSEDED:
    "This intent's nonce was used elsewhere (by another sender or a cancellation); do not send it again. Check closari_get_positions for the owner.",
  DROPPED: "Send the same intent and signature again, or build again with mode direct.",
  MODE_CHANGED: "Build the trade again; the signing mode changed.",
  EXPIRED:
    "Build the trade again; the old signature can never execute. If you sent it yourself in mode direct, check closari_get_positions before that.",
  NOT_KNOWN_YET:
    "It is not known yet whether this intent was executed. Do not build a new trade for the same purpose yet: ask closari_get_intent_status again in some seconds.",
  BUILT:
    "Sign and relay it. If it may already have been sent to the relay, send the same intent and signature again (it executes at most once), never a direct trade.",
  UNKNOWN:
    "Never built here, or purged after its deadline. Check closari_get_positions; build again if needed.",
};

export const TOOL_NAMES = [
  "closari_get_calendar",
  "closari_list_markets",
  "closari_get_market",
  "closari_quote",
  "closari_get_history",
  "closari_build_trade",
  "closari_relay_signed_trade",
  "closari_get_positions",
  "closari_get_account",
  "closari_build_claim",
  "closari_get_intent_status",
  "closari_build_lp_claim",
  "closari_build_lp_withdraw",
  "closari_build_unstake",
  "closari_recovery_info",
  "closari_get_settlement",
  "closari_get_builder",
  "closari_get_pool",
  "closari_get_status",
  "closari_get_stats",
  "closari_check_access",
  "closari_create_api_key",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export const TOOL_TEXT: Record<ToolName, { title: string; description: string }> = {
  closari_get_calendar: {
    title: "Trading calendar",
    description:
      "Trading sessions between two dates: the on-chain session and the reference table, early closes, skipped tokens and whether the day is listed.",
  },
  closari_list_markets: {
    title: "List markets",
    description:
      "Markets with their edges, latest prices (implied chances), volume, state, halt time and the settlement rule. Filter by date, ticker, format or state; page with cursor.",
  },
  closari_get_market: {
    title: "Market details",
    description:
      "One market: its full configuration, live prices at the chain head, final information and the settlement rule in plain words.",
  },
  closari_quote: {
    title: "Quote a trade",
    description:
      "The contract's own quote for buying or selling shares of one outcome at one pinned block: cost or proceeds, fee, average price and the prices before and after. Read only; nothing is sent.",
  },
  closari_get_history: {
    title: "Price history",
    description:
      "Price series per outcome for one market: every trade, or 1m, 5m, 15m, 1h or 1d buckets, at most 2,000 points.",
  },
  closari_build_trade: {
    title: "Build a trade",
    description: `Builds a buy or sell for the owner and gives an intent id, EIP-712 typed data for the owner's wallet to sign (EIP-3009 or Permit2) and a direct transaction the owner can send instead. Sells are direct only. In recovery mode, sells are built from the chain without the Closari API, and buys are refused. This server signs nothing and holds no key. ${poolCopy.CONTRACT_REVIEW}`,
  },
  closari_relay_signed_trade: {
    title: "Relay a signed buy",
    description: `Sends a buy that the owner signed from closari_build_trade. The relayer pays the gas and cannot change any field of the trade. Daily relay caps and a least order size apply (relay in closari_get_status, minGross in units of 0.000001 USDC). ${poolCopy.CONTRACT_REVIEW}`,
  },
  closari_get_positions: {
    title: "Positions",
    description:
      "An account's open positions, the USDC it can claim now (read live from the chain) and deferred claims. In recovery mode it is read from the chain without the Closari API, with the LP balance and stake.",
  },
  closari_get_account: {
    title: "Account",
    description:
      "An account's positions, claimable amounts, profit and loss per market (estimates before final), staking, LP balance, queued withdrawals and relays used today.",
  },
  closari_build_claim: {
    title: "Build claims",
    description:
      "One claim transaction per market where the account has USDC to claim now, deferred claims (claims a frozen wallet could not take earlier) included. Anyone may send them; the payout always goes to the account. Works without the Closari API in recovery mode.",
  },
  closari_get_intent_status: {
    title: "Intent status",
    description:
      "The status of a trade intent by its id: built, sent, mined, reverted, dropped, superseded, mode changed, expired, not known yet or unknown, with the safe next step. Use it before sending a signed intent again, and before building a new trade in its place. While it says NOT_KNOWN_YET, do not build one: ask again in some seconds.",
  },
  closari_build_lp_claim: {
    title: "Build an LP payout claim",
    description:
      "The claimWithdrawal call that pays an LP payout the pool owes to a receiver (owedWithdrawal), for example after a refused payout. Anyone may send it; the payout always goes to the receiver. Works without the Closari API in recovery mode.",
  },
  closari_build_lp_withdraw: {
    title: "Build an LP withdrawal",
    description:
      "Builds a house pool exit for the LP share owner: instant (withdrawInstant, paid now from free cash less the pool's exit fee, with a least amount of USDC) or queued (requestWithdraw, no exit fee, paid by the pool in queue order). The owner sends it from their own wallet. Works without the Closari API: in recovery mode it is built from the chain.",
  },
  closari_build_unstake: {
    title: "Build an unstake",
    description:
      "Builds unstake(amount) on the CLSR staking contract for the staker to send; pending stake is taken before mature stake. Always built from the chain, so it works without the Closari API; it needs CLOSARI_RPC_URL and CLOSARI_FACTORY.",
  },
  closari_recovery_info: {
    title: "Recovery info",
    description:
      "How to reach funds without Closari's services: the mode in effect and why, whether the Closari API answers, the contracts found from the factory, the scanned blocks, every permissionless exit with who may call it and when, and the settlement safety nets. With an account, what it can exit now. Works without the Closari API. Read only.",
  },
  closari_get_settlement: {
    title: "Settlement record",
    description:
      "The settlement record of one stock and day as Chainlink round evidence: the close round, the round after it, the guard values, the tie band, the void reason and every market's outcome, re-checked here with core's verifier on the record alone, or against the Chainlink feed when CLOSARI_RPC_URL is set.",
  },
  closari_get_builder: {
    title: "Builder rebates",
    description:
      "A builder address's fee rebates per market, the markets it can claim and the claim calldata.",
  },
  closari_get_pool: {
    title: "House pool",
    description: `The house pool: its USDC, NAVs, limits and queue, whether it takes deposits, the most the newest listed day can cost, and its measured results. ${poolCopy.POOL_FUNDING} ${DEPOSIT_ON_SITE} ${poolCopy.LOSE_ALL} ${poolCopy.SIMULATION} Settings change through a timelock (1 h at launch, later 48 h; see the summary).`,
  },
  closari_get_status: {
    title: "Status",
    description:
      "Indexer progress, open and recent alerts, settlement of the last 5 trading days, the USDC signing mode, relay state and the geofence mode.",
  },
  closari_get_stats: {
    title: "Stats",
    description:
      "Launch metrics by trading day: unique trading wallets, volume, active markets and safety stops, with the published growth targets when there are any (thresholdsNote says why there are none).",
  },
  closari_check_access: {
    title: "Check access",
    description:
      "Whether this API refuses new positions for the caller's jurisdiction, the geofence mode and what stays open.",
  },
  closari_create_api_key: {
    title: "Create an API key",
    description:
      "Creates an anonymous API key for higher rate limits. It is shown once and only its hash is kept. No email or identity.",
  },
};

export const FIELD = {
  address: "Market address (0x + 40 hex characters, any casing)",
  account: "Account address (0x + 40 hex characters)",
  owner: "The account that signs and owns the trade",
  builder: "Builder address for the builder rebate; it does not change what the trader pays",
  date: "ET trading date as YYYY-MM-DD, or a dayId",
  from: "Start: ET trading date as YYYY-MM-DD, or a dayId",
  to: "End: ET trading date as YYYY-MM-DD, or a dayId, at most 400 days after from",
  ticker: "Stock ticker, for example NVDA",
  kind: "Market format: ABOVE or RANGE",
  state:
    "Market state: TRADING, RESOLVED or VOIDED. TRADING lasts until the result, also after haltTs, when no trade is possible",
  limit: "Markets per page, 1 to 100 (default 20)",
  cursor: "nextCursor from the previous page",
  outcome:
    "Outcome index, a number (never a name). ABOVE: 1 = the settlement price is strictly above the strike, 0 = not above (a settlement price within 0.5% of the strike voids the market). RANGE: buckets ascend from 0; the index is the number of edges below the price",
  shares:
    "Number of shares in whole shares, for example 2 or 0.5 (up to 6 decimals). A winning share pays 1 USDC. Markets can be small: closari_quote shows how far a trade moves the price",
  side: "buy or sell (default buy)",
  maxTotal: "Buys only: the most USDC to pay including the fee, in whole USDC (for example 1.25)",
  minNet: "Sells only: the least USDC to receive after the fee, in whole USDC",
  slippageBps: "Allowed price move in basis points when no limit is given, 0 to 500 (default 50)",
  deadline:
    "Unix seconds after which the trade cannot execute; never after the halt (default 120 s from now)",
  mode: "auto, eip3009, permit2 or direct (default auto)",
  intentId: "intentId from closari_build_trade",
  signature: "The owner's 65-byte EIP-712 signature of typedData (0x + 130 hex characters)",
  markets: "Only these markets (optional)",
  interval: "trade, 1m, 5m, 15m, 1h or 1d (default 1h)",
  fromTs: "Start, unix seconds (optional)",
  toTs: "End, unix seconds (optional)",
  verify:
    "Re-check the record here with core's verifier: on the record alone, or against the Chainlink feed when a chain is configured (default true)",
  lpOwner: "The account that holds the LP shares and sends the withdrawal",
  lpShares: "LP shares in whole shares, for example 10 or 2.5; converted with the pool's decimals",
  lpKind:
    "instant (withdrawInstant: paid now from free cash, less the exit fee) or queued (requestWithdraw: no exit fee, paid in queue order)",
  receiver: "The address the USDC is paid to (default: the owner)",
  minAssets:
    "Instant only: the least USDC to receive after the exit fee, in whole USDC (default: the pool's quote less 0.5%)",
  staker: "The staking account; it sends the unstake itself",
  stakeAmount: "CLSR to unstake in whole tokens, for example 100 or 2.5",
  infoAccount: "An account to summarise what it can exit now (optional)",
} as const;

/** Recovery mode's fixed texts (D31–D35, §8b). */
export const RECOVERY_TEXT = {
  principle:
    "Closari holds no recovery power. With an RPC URL, the factory address and their own wallet, a user reaches their funds without any Closari service. This server signs nothing and holds no key.",
  deferredNote:
    "From the chain, deferred claims cannot be told apart: claimable includes them, so deferred is empty here.",
  notMarket: "This address is not a market the factory listed.",
  marketNotTrading:
    "This market no longer trades; it can be claimed once it has resolved or voided.",
  marketHalted:
    "Trading in this market has ended (by the chain's time, its haltTs has come). Its result follows after the close.",
  heldUntilResult:
    "From a market's haltTs (the open of its day, 9:30 ET) until its result after the close, its shares can be neither sold nor claimed.",
  gasFallback:
    "The gas could not be estimated, so the limit is the fallback (500,000 plus 25%, plus 80,000). Check the call before sending it.",
  instantShort:
    "The pool's free cash, after queued requests, does not cover this instant withdrawal now. Use kind queued: the pool pays it in queue order, with no exit fee.",
  lpSend: "Send the call from the owner.",
  lpQueued:
    "The pool pays queued requests in order; when it has paid, closari_build_lp_claim shows anything owed.",
  lpDecimalsDefault:
    "Neither the chain nor the API's pool response gave the LP decimals, so the pool's fixed 6 decimals were used.",
  lpDecimalsApi: "LP share decimals are from the API's pool response.",
  lpDecimalsChain: "LP share decimals are read from the pool.",
  tooSmall: "the amount is too small to protect with a minimum; give a larger amount",
  minAssetsNeeded:
    "must be given here: the API's pool response does not give navInstant, totalSupply and the exit fee to quote from",
  noLpOwed: "No LP payout is owed to this receiver.",
  lpQueueWait: "Queued withdrawal requests are processed in order by the pool; check again later.",
  lpOtherReceiver: (receiver: string, owner: string) =>
    `WARNING: the USDC goes to ${receiver}, which is not the owner ${owner}. The contract pays whoever is named, and nobody can take it back. Send this only if the owner asked for exactly this address.`,
  lpClaimSend: "Send the call from any account; the payout goes to the receiver.",
  processQueue:
    "A matured queued request is waiting: anyone may call processQueue(maxItems) on the pool while no traded market is live, then check again.",
  unstakeSend:
    "Send the call from the staking account itself; pending stake is taken before mature stake.",
  chainMissing:
    "Set CLOSARI_RPC_URL (an RPC for the chain that gives event logs) and CLOSARI_FACTORY (the factory address) to read the chain and build exits without the Closari API.",
  chainDown:
    "The chain could not be read through the configured RPC; try again or use another RPC.",
  apiSkipped: "Not checked: recovery mode never calls the Closari API.",
  modeRecovery: "CLOSARI_MODE is recovery, so the Closari API is never called",
  modeApi:
    "CLOSARI_MODE is api, so the chain is used only by the chain-only tools and, when it is configured, for the LP share decimals and to check a settlement record against the Chainlink feed",
  modeAutoUp: "the Closari API answers",
  modeAutoDownNoChain: "the Closari API could not be reached and the chain is not configured",
  settledToClaim: "to claim",
  settledNothing: "nothing to claim (claimed or lost)",
  /** Pool shares are transferable, so a holder need not be the team. */
  poolExits: `${poolCopy.POOL_FUNDING} Whoever holds its LP shares can still withdraw, queue a withdrawal and claim what the pool owes.`,
  claimMany:
    "claimMany(accounts) on a market claims for several accounts at once; this server lists it but does not build it.",
} as const;

/** Display labels of an outcome index by market kind (FIELD.outcome's convention, SettlementOracle._settle). */
export const OUTCOME_LABELS = {
  ABOVE: ["no", "yes, above the strike"],
  bucket: "bucket",
  unknown: "outcome",
} as const;

/** The display label of `outcome` in a market of `kind` (a name from core's KINDS). */
export function outcomeLabel(kind: string, outcome: number): string {
  if (kind === "ABOVE")
    return OUTCOME_LABELS.ABOVE[outcome] ?? `${OUTCOME_LABELS.unknown} ${outcome}`;
  if (kind === "RANGE") return `${OUTCOME_LABELS.bucket} ${outcome}`;
  return `${OUTCOME_LABELS.unknown} ${outcome}`;
}

/** §8b: every permissionless exit, with who may call it and when. */
export const EXIT_TABLE = [
  {
    contract: "Market",
    function: "claim(account)",
    whoMayCall: "Anyone; the payout goes to the account",
    when: "After the market resolved or voided, while claimable(account) is above zero (deferred claims included)",
    tool: "closari_build_claim",
  },
  {
    contract: "Market",
    function: "claimMany(accounts)",
    whoMayCall: "Anyone; each payout goes to its account",
    when: "The same, for several accounts in one market",
    tool: null,
  },
  {
    contract: "Market",
    function: "sell(outcome, shares, minNet, deadline, builder)",
    whoMayCall: "The share owner",
    when: "While the market trades, before haltTs (the open of the market's day, 9:30 ET)",
    tool: "closari_build_trade (sells)",
  },
  {
    contract: "House pool",
    function: "withdrawInstant(shares, receiver, minAssets)",
    whoMayCall: "The LP share owner",
    when: "When free cash, after queued requests, covers it",
    tool: "closari_build_lp_withdraw (instant)",
  },
  {
    contract: "House pool",
    function: "requestWithdraw(shares, receiver)",
    whoMayCall: "The LP share owner",
    when: "Any time; paid in queue order",
    tool: "closari_build_lp_withdraw (queued)",
  },
  {
    contract: "House pool",
    function: "claimWithdrawal(receiver)",
    whoMayCall: "Anyone; the payout goes to the receiver",
    when: "While owedWithdrawal(receiver) is above zero",
    tool: "closari_build_lp_claim",
  },
  {
    contract: "Staking",
    function: "unstake(amount)",
    whoMayCall: "The staker",
    when: "Any time, except while the CLSR token itself refuses transfers (a pause or a blocklist); pending stake is taken before mature stake",
    tool: "closari_build_unstake",
  },
] as const;

/** §8b: the settlement safety nets that need no operator. */
export const SAFETY_NETS = [
  {
    contract: "Settlement oracle",
    function: "settleClose(token, dayId, roundId)",
    whoMayCall:
      "Anyone, with no fee and no price data. roundId is the last round of the token's Chainlink proxy (clFeed in the factory's dayInfo) written at or before the session close (its updatedAt at or before closeTs), in the proxy's current phase or, when that phase has no round by then, the phase before it; read it with latestRoundData and getRoundData on the proxy. Any other round id reverts. The fee router credits the caller a close bounty as far as the bounty fund allows; the caller collects it with claimBounty",
    when: "More than 5 minutes (300 s) after the session close, until 2 hours (7,200 s) after it, while the day is not final; the day is final at once",
  },
  {
    contract: "Settlement oracle",
    function: "voidExpired(token, dayId)",
    whoMayCall: "Anyone",
    when: "When the day is not final and more than 2 hours have passed since the session close; the day is then final as a void, and settleMarkets voids its markets",
  },
  {
    contract: "Settlement oracle",
    function: "settleMarkets(token, dayId, from, to)",
    whoMayCall: "Anyone",
    when: "Once the day's close is final; resolves or voids the day's markets in batches",
  },
  {
    contract: "Fee router",
    function: "distribute(market)",
    whoMayCall: "Anyone",
    when: "On a resolved market, before its sweep: the pool refuses the sweep of a resolved market until its fees are distributed",
  },
  {
    contract: "Market",
    function: "sweep()",
    whoMayCall: "Anyone",
    when: "Once per market after it resolved or voided (a resolved market after distribute); moves the cash above what claims need to the house pool",
  },
  {
    contract: "House pool",
    function: "processQueue(maxItems)",
    whoMayCall: "Anyone",
    when: "While no traded market is live, so every traded market must be swept before it runs; pays matured queued requests in order while free cash covers them",
  },
] as const;

export const NEXT_STEPS = {
  sign: "Sign typedData with the owner's wallet as EIP-712 typed data (eth_signTypedData_v4).",
  relay:
    "Call closari_relay_signed_trade with intentId and the signature. The relayer pays the gas.",
  permit2Approve:
    "Permit2 needs a USDC allowance: send approve from the owner and wait for it to be mined before relaying.",
  directAlt: `Or call closari_build_trade again ${DIRECT_TAIL}`,
  directSell: "Send direct from the owner with the gas limit given. Sells are never relayed.",
  directBuy: "Send approve from the owner when present, then direct, with the gas limit given.",
  fundsUnchecked:
    "The owner's USDC balance or allowance was short when this was simulated; the trade fails until it is enough.",
  afterRelay:
    "When the transaction is mined, closari_get_positions shows the shares; closari_get_account shows the relay status.",
  claim:
    "Send each transaction from any account; the payout goes to the account named in the claim.",
  nothingToClaim: "Nothing is claimable now for this account.",
  apiKey: APIKEY_USE,
} as const;

/** On Base Closari's contracts know a stock by a contract of their own, and both addresses are in the answers. */
export const STOCK_ADDRESSES = (stockToken: string, view: string) =>
  `The stock token is ${stockToken}. Closari's contracts read it through their own contract ${view} (the field token), which is no token: nobody can buy, hold or send it.`;

/** A market between its halt and its result has the state TRADING and takes no trade. */
export const WAITING = {
  market: (halt: string, close: string) =>
    `TRADING, but trading ended at ${halt}; the result follows after the close at ${close}`,
  positions: (n: number) =>
    ` (${n} ${n === 1 ? "waits for its result" : "wait for their results"} and can be neither sold nor claimed until then)`,
} as const;

export const DISPLAY_NOTE = "Display values only; the base-unit strings in data are authoritative.";
export const VERIFY_FAILED = "The bundle could not be re-verified here.";

export const SETTLEMENT_TEXT = {
  checksPassed: "checks passed",
  onRecord: "on the record alone",
  againstChain: "against the chain",
  chainUnread: "the Chainlink feed could not be read here, so the chain checks did not run",
  chainBehind: "the configured RPC is behind the settlement block, so the chain checks did not run",
  noRound: "no close round",
  checkFailed: "check failed",
  checksFailed: "checks failed",
  recomputes: "outcomes recompute",
  noRecompute: "outcomes do not recompute",
  notRecomputed: "outcomes were not recomputed",
  noneFinal: "no market is final yet",
  recordSays: "this record says that",
  flagUnread: "voided the day, which only level 3 reads from the chain",
  incomplete: "the server's record is incomplete",
  nothingToCheck: "so there is nothing to check here",
  matches: "matches the server",
  mismatch: "does not match the server",
  serverFailed: "the server reports a failed check that did not run here",
  noServer: "the server has no verification",
} as const;

export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
