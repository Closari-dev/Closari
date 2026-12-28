# Changelog

A version is the state of the whole repository from which the contracts were deployed. Each one names that commit here; the
tag `v` and the version is for the same commit.

## 1.0.0 (deployed on 2026-12-27, first trading day 2026-12-28)

The launch version, on Base (8453). Deployed from commit `4103f7155c4ead9d761d2273de92369a31c57400`.

**Markets**

- Six stocks: NVDA, TSLA, AMZN, GOOGL, INTC and MSTR, with one market a stock and trading day: does it close above its price at the listing?
- Trading runs from the evening before until the session opens at 9:30 ET.
- Settlement by formula from the stock token's Chainlink feed: the last round written at or before the bell. A result within
  0.5% of a strike or an edge, a corporate action, or a missing round voids the market.
- A void pays every share the average price of the last hour of trading. When the price ends too close to the strike,
  or after a dividend or a split, it pays the market's opening prices, which no trade can move.
- A trading fee of 0.50%, half of that during the launch period, and an extra part that rises from 9:00 ET until trading ends.
  How fees are split is fixed in the code.

**The pool**

- The team starts it with 100 USDC. Once the owner opens deposits, everybody can take part, up to 10,000 USDC in all.
- A market can cost it at most its budget of 2 USDC, so 12 USDC a day. Depositors can lose money.

**Roles**

- Settings go through a timelock: 1 hour during the launch period, then 48 hours. A guardian can pause or skip listings, void
  a market before trading ends, and cancel a proposal.

**Around it**

- Keeper, indexer, public API with a gasless relay, an MCP server for agents, and the site.
- $CLSR staking is prepared and starts when the token exists.

The contracts have not had an external review yet.
