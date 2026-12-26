// Fixed English strings for every error code (spec §8.7). Checked by scripts/checks/check-api-copy.ts.
export const ERROR_MESSAGES = {
  BAD_REQUEST: "The request does not match the schema.",
  BODY_TOO_LARGE: "The request is too large.",
  NOT_FOUND: "Nothing was found for this request.",
  API_KEY_INVALID: "The API key is unknown or was deleted.",
  STAKE_LINK_INVALID: "The stake link signature, time or account is not valid.",
  GEO_BLOCKED:
    "New positions and pool deposits cannot be made from this jurisdiction through this API. Exits stay open.",
  RATE_LIMITED: "Too many requests. Wait and try again.",
  MARKET_NOT_TRADING: "This market is not trading.",
  MARKET_HALTED: "Trading in this market has ended. Its result follows after the close.",
  CORPORATE_ACTION_STOP: "Trading is stopped for a corporate action on this stock token.",
  SIMULATION_REVERTED: "The transaction would revert.",
  INTENT_EXPIRED: "The intent deadline has passed.",
  USDG_MODE_CHANGED: "The signing mode changed since this trade was built. Build it again.",
  SIGNATURE_INVALID: "The signature does not match the intent owner.",
  RELAY_DISABLED: "Relaying is not available now. Send the transaction directly.",
  RELAY_ACCOUNT_CAP:
    "This account has no relayed trades left today. Send the transaction directly.",
  RELAY_CONNECTION_CAP:
    "This internet connection has no relayed trades left today. Send the transaction directly.",
  RELAY_GLOBAL_CAP: "Today's relay budget is used up. Send the transaction directly.",
  RELAY_ORDER_TOO_SMALL:
    "This trade is too small to be relayed. Make it larger, or send the transaction directly.",
  RELAY_DUPLICATE: "This intent was already relayed.",
  RELAY_OWNER_CONTRACT:
    "This account holds code (a smart wallet or a delegated account), so a signed purchase may fail and is not relayed. Buy with an ordinary transaction instead: build the trade with mode direct.",
  RELAY_GAS_LIMIT:
    "This trade needs more gas than the relayer allows. Send the transaction directly.",
  RELAY_FEE_CAP:
    "Network fees are above the relayer fee cap now. Try again later or send the transaction directly.",
  DEPOSITS_CLOSED: "The pool takes no deposits now. Withdrawals stay open.",
  DEPOSITS_FROZEN:
    "Deposits pause until the day's traded markets are settled. Withdrawals stay open.",
  DEPOSIT_CAP_REACHED: "This deposit would take the pool above its cap. A smaller one may fit.",
  DEPOSIT_PRICE_STRETCHED:
    "The pool's price is stretched by open trades: this deposit would cost more at once than its limit. Wait until they are settled, minutes after the bell.",
  DEPOSIT_TOO_SMALL: "This deposit is below the least amount.",
  WITHDRAW_REQUEST_TOO_SMALL:
    "These shares are worth less than a queued withdrawal must be. Use the instant withdrawal, which takes any amount.",
  STREAM_BACKPRESSURE: "The stream connection fell too far behind and was closed.",
  UPSTREAM_RPC: "The chain could not be read. Try again.",
  CHAIN_TIME_LATE:
    "The chain runs behind real time now, so its trading hours cannot be relied on. There are no quotes and no relays until it has caught up.",
  INDEXER_BEHIND: "The indexer has not reached the requested block yet.",
  INTERNAL: "Something went wrong on the server.",
} as const;
/** With SIMULATION_REVERTED, when the size is what is wrong. */
export const TRADE_TOO_LARGE =
  "This trade is larger than this market takes now. maxShares is the largest one, in units of 0.000001 shares.";
