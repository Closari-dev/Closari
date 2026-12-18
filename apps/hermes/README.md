# @closari/hermes

Client for Pyth's Hermes service (Backend §4.2). `HermesClient.fetchUpdateAt(feedId, ts)` returns the first update at or after `ts`; `selectTier` picks settlement tier A, B or C for an open or a close, accepting only the update `parsePriceFeedUpdatesUnique` accepts (the first one in the window). The API key is optional in code; `apiKeyHeader` selects the header (unconfirmed terms, Backend §1).

Tests: `bun test apps/hermes`. The live test runs only with `HERMES_URL`, `HERMES_LIVE_FEED` and `HERMES_LIVE_TS` set.
