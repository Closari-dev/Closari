// Shared settlement copy (Chainlink settlement spec §11.9 and §11.5). The API, MCP server and site import these
// strings; they never say "official close".
import type { StateName, VoidReasonName } from "./enums.ts";

/** Each of the MCP server's tool descriptions ends with this rule and has 2,048 characters at most: a longer sentence here breaks
 *  apps/mcp/test/unit/catalogue.test.ts. The 1.37% is INTC's on 2026-10-30 (docs/measurements). */
export const SETTLEMENT_RULE =
  "Close means Closari's settlement price, not the exchange's closing print: the Chainlink price at the bell, usually within 0.5% of that print (up to 1.37% off on Base so far). It is the last round at or before 16:00 ET (13:00 on early-close days), in token terms.";
/** Said wherever a price could be taken for the share's. */
export const TOKEN_PRICE =
  "A price here is the price of the stock token, not exactly of the share: Chainlink's feed gives the share's price times the token's multiplier. The multiplier grows on the day a dividend is paid, and a split changes it.";
/** Which days are left out (calendar/left-out.ts). The keeper's rule and the guardian's, not one of the contracts. */
export const LEFT_OUT_DAYS =
  "Closari's keeper lists no market of a stock for the day on which its dividend is paid, for the day of a split and for the trading day before a split, and the guardian blocks such a day. If somebody else lists it before the block, the day voids when the change or the pause is there at its settlement.";
/** What the contracts cannot see (security/triage.md, Base). The deposit form shows the first two as well. */
export const COINBASE_TRUST =
  "Whoever controls Coinbase's keys for a stock token could change its share ratio, or pause its price, shortly before the close and undo it again. The day could then settle on a wrong price. The contracts refuse only a price that is more than double or less than half the day's reference price. Closari's monitor raises an alert, but nobody can undo a settled day.";
export const CHAIN_CLOCK =
  "If Base stops for a while, its clock can lie behind real time afterwards, and trades could then be made with knowledge of later prices. Closari pauses its own quotes while the clock is late, and the guardian can void the open markets before trading ends. This follows from a rule that Base documents; it is partly unproven.";
/** docs/measurements/2026-12-25-base-feeds.md: differences and counts only. */
export const CLOSE_DISTANCE =
  "The result follows the feed's last round at or before 16:00 ET (13:00 on early-close days). On 570 stock days on Base, from August to December 2026, it lay within 0.42% of the exchange's closing price on 95% of them and 1.37% away at most, on a day when the price moved fast into the bell. On the 474 of these days that had a winner, the exchange's closing price never lay on the other side of the strike. On 16 of the 92 ties it did, and those markets were void. That does not rule out a wrong winner: a distance just over 0.5% is enough for one, 7 of the 570 days were over 0.5% and 1 over 1%, the sample is small, and a sudden move at the bell counts. Nothing in the contracts would catch an error of the feed at the close that is smaller than a factor of two.";
export const HALT_RULE =
  "Trading ends at each market's haltTs, when the US market opens on that day (9:30 ET); the result follows after the close.";
export const VOID_RULE =
  "The market is voided if a strike or range edge lies within 0.5% of the settlement price; if a split, dividend or other corporate action touches the stock token that day, or its price feed is paused; if the last round is more than about a day old, or is more than double or less than half the day's reference price; or if no usable round is recorded within two hours of the bell. A voided market pays every position at its void prices, not at cost: when a strike or range edge is that close, or after a corporate action, the market's opening prices, otherwise its 60-minute average before the halt. The guardian belongs to the Closari team, which has its own money in the pool. It can also void a market before its trading ends. That is meant for an unscheduled exchange closure, but the contract does not check the reason. The void prices are then the average over the market's whole trading life.";
/** §11.9, exactly: tool descriptions, API copy and the site footnote. */
export const CLOSE_RULE_TEXT = `${SETTLEMENT_RULE} ${HALT_RULE} ${VOID_RULE}`;
/** The settlement page's addition (§11.9). */
export const FEED_STEP_NOTE =
  "The feed writes a new round when the price moves 0.5%, or once a day. Between rounds the market can move up to that much, which is why a market whose strike is that close is voided instead of decided.";

/** How a day ended, for the texts: at a price, at a round that a guard refused, or expired without a round. */
export type DayEnd = "price" | "refused" | "expired";
export type CloseView = { finalKind: "settled" | "expired" | null; dayVoid: VoidReasonName };
export function dayEnd(c: CloseView): DayEnd {
  if (c.finalKind === "expired") return "expired";
  return c.dayVoid === "NONE" ? "price" : "refused";
}

/** What the texts need of a record: how its day ended, and whether any market is final. Between settleClose and
 *  settleMarkets every market still trades, so there is no on-chain result to match. A market that a guardian voided
 *  before the bell is none either while others trade; a day whose markets were all voided by a guardian is final. */
export type RecordView = CloseView & { anyFinal: boolean };
export const recordView = (b: {
  close: CloseView;
  markets: readonly { state: StateName; voidReason: VoidReasonName | null }[];
}): RecordView => {
  const trading = b.markets.some((m) => m.state === "TRADING");
  return {
    finalKind: b.close.finalKind,
    dayVoid: b.close.dayVoid,
    anyFinal: b.markets.some(
      (m) => m.state !== "TRADING" && !(trading && m.voidReason === "GUARDIAN"),
    ),
  };
};

const TOKEN_FLAG: Partial<Record<VoidReasonName, string>> = {
  CORP_ACTION: "a corporate action",
  ORACLE_PAUSED: "an oracle pause",
};
/** Whether a verification read the token's corporate-action and pause flags at the settlement block. The check says so,
 *  not the level: a day can stop below level 3 for another reason, with its flags read. */
export const flagsRead = (checks: Readonly<Record<string, boolean>>): boolean =>
  checks["archive.token"] !== undefined;
/** What voided the day by the record's word alone, because nobody read the token's flags. Null for every other day. */
export function unreadFlag(v: { flagsRead: boolean; dayVoid: VoidReasonName }): string | null {
  return v.flagsRead ? null : (TOKEN_FLAG[v.dayVoid] ?? null);
}

/** Who read the Chainlink feed for a verification: a visitor's browser, or the indexer (the result the API serves). */
export type FeedReader = "browser" | "indexer";
const FEED_READER: Readonly<Record<FeedReader, string>> = {
  browser: "this browser",
  indexer: "Closari's indexer",
};

const ON_RECORD = "This was checked on the record alone.";
const REFUSED =
  "A guard refused that round, so the day is void and no outcome is computed from the price.";

/** The verification level sentence (§11.5). It depends on what the day was and on whether the checks passed, not on
 *  the level alone: a failed record is never "not checked", and a void day claims no outcome from a price. */
export function levelText(
  v: { level: 0 | 1 | 2 | 3; ok: boolean; flagsRead: boolean } & RecordView,
  by: FeedReader,
): string {
  const who = FEED_READER[by];
  const end = dayEnd(v);
  if (!v.ok) {
    // The failed check belongs to the level after the one reached: the feed after 1, the settlement block after 2.
    if (v.level === 1)
      return `Checks failed. This record passes every check on its own, but it does not match what ${who} read from the Chainlink feed.`;
    if (v.level === 2)
      return `Checks failed. This record matches the rounds that ${who} read from the Chainlink feed, but not the feed or the token as they stood when the day settled.`;
    return "Checks failed. At least one check on this record did not pass, so what it says about the day is not confirmed.";
  }
  if (v.level === 0)
    return "Not checked. Only the settlement event was read; which Chainlink round was used is not checked.";
  // An expired day has no round, so nothing is ever read from the feed for it (level 1 at most).
  if (end === "expired")
    return `Rule-checked. Nobody settled the close in time, so there is no round, and every market of the day voids. ${ON_RECORD}`;
  const flag = unreadFlag(v);
  const refused = flag
    ? `This record says that ${flag} voided the day, so no outcome is computed from the price. Only level 3 reads that from the chain.`
    : REFUSED;
  if (v.level === 1) {
    const round =
      "Rule-checked. The round in this record is the last Chainlink round written at or before the bell";
    if (end === "refused") return `${round}. ${refused} ${ON_RECORD}`;
    return v.anyFinal
      ? `${round}, its guards pass, and every outcome recomputes. ${ON_RECORD}`
      : `${round}, and its guards pass. No market is final yet. ${ON_RECORD}`;
  }
  const read =
    v.level === 2
      ? `Rule-checked against the chain. The same round and the round after it were read from the Chainlink feed by ${who}.`
      : "Checked at the settlement block. The feed and the token's state were read as they stood when the day settled.";
  return end === "refused" ? `${read} ${refused}` : read;
}
