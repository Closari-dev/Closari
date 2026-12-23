# Changelog

A version is the state of the whole repository from which the contracts were deployed. Its tag names that commit.

## 1.0.0 (planned for 2026-12-28, not deployed yet)

The launch version, on Robinhood Chain (4663).

**Markets**

- Three stocks: NVDA, TSLA and PLTR. Each trading day has two "close above" markets and one range market for each stock.
- Trading runs from the evening before until the session opens at 9:30 ET.
- Settlement by formula from the stock token's Chainlink feed: the last round written at or before the bell. A result within
  0.5% of a strike or an edge, a corporate action, or a missing round voids the market.
- A void pays every share the average price of the last hour of trading. After a dividend or a split it pays the market's
  opening prices, which no trade can move.
- A trading fee of 0.50%, half of that during the launch period, and an extra part that rises from 9:00 ET until trading ends.
  How fees are split is fixed in the code.

**The pool**

- Only the team funds it. A market can cost it at most its budget: 140 USDG on the launch day.

**Roles**

- Settings go through a timelock: 1 hour during the launch period, then 48 hours. A guardian can pause or skip listings, void
  a market before trading ends, and cancel a proposal.

**Around it**

- Keeper, indexer, public API with a gasless relay, an MCP server for agents, and the site.
- $CLSR staking is prepared and starts when the token exists.

The contracts have not had an external review yet.
