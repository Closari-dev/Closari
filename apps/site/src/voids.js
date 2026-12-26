// What a cancelled market pays (MarketSettlement.voidFinal). Every page and both trade reviews import these sentences.

/** Every reason, for the pages. */
export const VOID_PAYS =
  "If the settlement price lands within 0.5% of a strike or an edge, or if a dividend or a split voids the market, every share is paid at its opening price, and whoever paid more loses the difference. Any other void pays the average price over the last hour of trading, or over the market’s whole life if the guardian voided it. The fees paid in that market come back.";

/** The tie of a strike market. */
export const TIE_RULE =
  "If the settlement price lands within 0.5% of the strike, nobody wins: the market is void. Every share is paid at its opening price, about 0.50 USDC at launch, and the fees come back. Whoever paid more loses the difference.";

/** How often that would have happened with one strike at the price of the listing: docs/measurements/2026-12-25-base-feeds.md, for
 *  the launch's six stocks. 92 of 566 markets by Base's own feeds (16.3%), and 93 of 566 expected by five years of closes. */
export const TIE_PAST =
  "About one market in six is likely to end this way, because its strike is close to the price at listing. On 95 trading days on Base it was 92 of 566 markets.";

/** The other reasons, after TIE_RULE. */
export const OTHER_VOIDS =
  "A dividend or a split voids a market too, and pays the opening price as well: whoever paid more loses the difference. Any other void pays the average price over the last hour of trading, or over the market’s whole life if the guardian voided it. The fees come back each time.";

/** Who sends a payout (the keeper's CLAIM_MIN). */
export const KEEPER_PAYS =
  "The keeper pays claims of 0.10 USDC or more by itself, as long as its gas money lasts. A smaller claim stays yours: claim it yourself at any time.";
