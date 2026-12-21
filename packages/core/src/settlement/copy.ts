// Shared settlement copy (Chainlink settlement spec §11.9 and §11.5). The API, MCP server and site import these
// strings; they never say "official close".
export const SETTLEMENT_RULE =
  "Close means Closari's settlement price: the Chainlink price at the bell, accurate to ±0.5%. It is the last Chainlink round for the stock token written at or before 16:00 ET (13:00 on early-close days), in stock-token terms; it is not the exchange's closing print.";
export const HALT_RULE =
  "Trading halts at each market's haltTs, 10 minutes before the bell (15:50 ET on a full day).";
export const VOID_RULE =
  "If no usable round exists, or a strike or range edge lies within 0.5% of the settlement price, the market is voided and every position is paid at the market's void prices (its 60-minute average before the halt), not at cost.";
/** §11.9, exactly: tool descriptions, API copy and the site footnote. */
export const CLOSE_RULE_TEXT = `${SETTLEMENT_RULE} ${HALT_RULE} ${VOID_RULE}`;
/** The settlement page's addition (§11.9). */
export const FEED_STEP_NOTE =
  "The feed writes a new round when the price moves 0.5%, or once a day. Between rounds the market can move up to that much, which is why a market whose strike is that close is voided instead of decided.";
/** Verification level sentences (§11.5). */
export const LEVEL_TEXT: Readonly<Record<0 | 1 | 2 | 3, string>> = {
  0: "Not checked. Only the settlement event was read; which Chainlink round was used is not checked.",
  1: "Rule-checked. The round in this record is the last Chainlink round written at or before the bell, its guards pass, and every outcome recomputes. This was checked on the record alone.",
  2: "Rule-checked against the chain. The same round and the round after it were read from the Chainlink feed through this site's network connection.",
  3: "Checked at the settlement block. The feed and the token's state were read as they stood when the day settled.",
};
