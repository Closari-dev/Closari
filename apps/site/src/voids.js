// What a cancelled market pays (MarketSettlement.voidFinal). Every page and both trade reviews import these sentences.

/** Every reason, for the pages. */
export const VOID_PAYS =
  "If the settlement price lands within 0.5% of a strike or an edge, or if a dividend or a split voids the market, every share is paid at its opening price. Any other void pays the average price over the last hour of trading, or over the market’s whole life if the guardian voided it. The fees paid in that market come back.";

/** The tie of a strike market. */
export const TIE_RULE =
  "If the settlement price lands within 0.5% of the strike, nobody wins: the market is void. Every share is paid at its opening price, about 0.50 USDG at launch, and the fees come back.";

/** How often that happened with the strike at the listing's price (replay of 30 days: 11 of 89 markets). For that strike
 *  only. */
export const TIE_PAST =
  "In a test on 30 past days this happened to about one market in eight.";

/** The other reasons, after TIE_RULE. */
export const OTHER_VOIDS =
  "A dividend or a split voids a market too, and pays the opening price as well. Any other void pays the average price over the last hour of trading, or over the market’s whole life if the guardian voided it. The fees come back each time.";

/** Who sends a payout (the keeper's CLAIM_MIN). */
export const KEEPER_PAYS =
  "The keeper pays claims of 0.10 USDG or more by itself, as long as its gas money lasts. A smaller claim stays yours: claim it yourself at any time.";
