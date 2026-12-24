// What a cancelled market pays (MarketSettlement.voidFinal). Every page and both trade reviews import this sentence.
export const VOID_PAYS =
  "If a market is voided because of a dividend or a split, every share is paid at its opening price. For any other reason it is paid at its average price over the last hour of trading, or over the market’s whole life if the guardian voided it. The fees paid in that market come back.";

// The tie zone of a strike market, and how often it was hit when the strike is the price at listing (replay of 30 days:
// 11 of 89 markets). The second sentence holds for that strike only.
export const TIE_RULE =
  "If the settlement price lands within 0.5% of the strike, nobody wins: the market is void. Every share is paid at its average price over the last hour of trading, and the fees come back.";
export const TIE_PAST =
  "In a test on 30 past days this happened to about one market in eight.";
