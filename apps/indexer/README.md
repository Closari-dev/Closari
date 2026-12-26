# @closari/indexer

Ingests every Closari event into Postgres 16 + TimescaleDB (M5a spec `docs/superpowers/specs/2026-12-20-closari-m5a-indexer-api-design.md` §6): adaptive `eth_getLogs` paging, one transaction per page (rows, derived state, block hashes, cursor, `NOTIFY closari`), reorg repair within `REORG_WINDOW`, settlement proof bundles, and the monitor (§7).

Run: `bun run indexer` with the environment from `infra/shared-host/indexer.env.example` (`START_BLOCK` is required). `--reset` empties the chain tables after a redeploy; `--resync-from <block>` rewinds there. Tests: `bun test apps/indexer/test/unit`; with `TEST_DATABASE_URL`, `bun run services:test`.

## Archive RPC and settlement record levels

Every final day gets a settlement record (Chainlink round evidence), verified at level 2 from current chain state, or at level 3 at the settlement block when one of the RPCs serves historical state.

`RPC_URL` serves the head, the event logs and new state. What it does not answer goes to `RPC_URL_SECONDARY`: everything while it is silent or refuses, and state that it has forgotten. While all is well the second one is asked only for its newest block, once a minute. Each request for event logs carries `eth_blockNumber` in the same HTTP request: a node that has not reached the end of the range yet answers for what it has without a word, so such an answer is refused and asked for again. The requests name their addresses: the core contracts, then the markets that are known and those that the factory lists in the same page, at most `LOG_ADDRESSES_MAX` (10) in one request and `LOG_SPAN_MAX` (50,000) blocks. With three markets a day one page takes one request more every three trading days, so after some months an RPC that takes more addresses is worth its price.

- `RPC_ARCHIVE`: unset, the indexer probes the RPCs at start: it asks for state at `START_BLOCK`, or of a day ago when that block is younger. `true` or `false` overrides the probe. On the live chain (Base, 8453) an RPC without historical state refuses to start unless `RPC_ARCHIVE=false` is set explicitly (level 3 is expected there); the refusal names the variable and never the URL.
- A settled day's record that failed a check (for example, the node did not know a round yet) or stopped below the expected level is short: it is built again with a backoff (5 minutes, doubling, at most every 6 hours), at most 8 times per day. Its alerts stay open meanwhile and resolve once a rebuild passes. Incomplete records and expired days' records are not rebuilt, because they come from the database alone. The count is kept in `service_state` (`indexer.proofShort:<token>:<day>`), so a restart does not reset it. At the cap the day is no longer rebuilt and one warn alert, `proofLevelStuck:<token>:<day>`, is raised.
- The way back from the cap: a start on an archive RPC (`RPC_ARCHIVE=true`, or a probe that finds historical state) queues every capped day again and resolves their stuck alerts. To queue every short day again by hand, run `delete from service_state where key like 'indexer.proofShort:%'`.
- A record that cannot be built (its evidence could not be read) is tried again with a backoff (30 seconds, doubling, at most every 15 minutes) until it builds. The third failure in a row raises `proofBuildFailing:<token>:<day>`, which resolves when the day builds.
- A day that stopped at level 2 only because the settlement block itself changed the feed's latest round or the token's state is final at level 2 with a note and is not rebuilt: the monitor raises `proofLevelSameBlock` (the feed) or `proofLevelSameBlockToken` (the token state, whose void at the bell was not confirmed at level 3) instead of `proofLevelShortfall`.

## Timelock alerts

The monitor watches the factory's timelock on its own loop, every 15 seconds and from the chain's head, so it goes on while ingestion lags or is halted.

- `timelockProposed` (critical): every proposal, at once, with its id, what its calls do and the time from which anyone can execute it. Calls that can do harm come on top, all of them: everything except the fees, the bounties, the market template and the staking tiers, and so also every call that the monitor does not know. When they do not fit in one message, the text begins with how many are missing. It is also raised for a proposal that was executed between two runs or while the monitor was down. It resolves when the proposal is executed or cancelled.
- `timelockWatchReset` (critical): the watch's stored position was above the chain's head or no number. The watch starts again from `START_BLOCK`.
- `timelockUnexecuted` (warn): the time has come, and the proposal is neither executed nor cancelled.
- `timelockNoDelay` (critical) and `timelockDelayShort` (warn), on the live chain only: the delay is 0 after the setup, or under 48 hours after `TIMELOCK_FINAL_DELAY_BY`. Without that setting a short delay warns from the start.

A webhook that fails or refuses a post is tried again after 2, 10 and 30 seconds.

## Feed and settlement-record alerts

The monitor reads each listed asset's Chainlink proxy on its own loop and checks every settlement record. Alert lines carry the code below; `GET /v1/status` lists the open ones. The severity of every alert, and what to do about it, is in the alert table of `infra/README.md`.

A feed that cannot be read (an RPC error) holds back no other feed; three failed runs in a row raise `jobFailed:monitor.feeds`. A feed alert resolves only when the feed is measured again: while its proxy cannot be read, or its step has not been measured since a restart, its open alerts stay as they are. `feedStale` also resolves when the session ends.

| Code                       | Raised when                                                                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `feedUnreadable`           | The proxy reverts on `latestRoundData`                                                                                                      |
| `feedStale`                | In the trading window, the feed has written no round for 20 hours                                                                           |
| `feedPhaseChange`          | The proxy moved to a new aggregator phase (seen on the proxy or in a settlement): check its earliest rounds                                 |
| `feedAccessController`     | The proxy has an access controller, so the oracle may no longer read it                                                                     |
| `feedStepAboveBand`        | The feed's median step over the last 5 trading days is above 125% of its tie band (the feed's deviation threshold may have changed)         |
| `proofLevelShortfall`      | A record passed every check it ran but stopped below the level the indexer's RPC should reach (a read failed); it is rebuilt with a backoff |
| `proofLevelSameBlock`      | A record stopped at level 2 because the settlement block itself changed the feed's latest round                                             |
| `proofLevelSameBlockToken` | A record stopped at level 2 because the settlement block itself changed the token's corporate-action or pause state                         |
| `proofLevelStuck`          | A record that failed a check or stopped below the expected level reached the rebuild cap (8); see the SQL above to queue it again           |
| `proofBuildFailing`        | A day's record failed to build three times in a row (its evidence could not be read); it resolves when the day builds or is no longer due   |

After a `feedPhaseChange`, also run the feed check (`RPC_4663=<url> bun run --cwd packages/core feed-check`). It fails a proxy that the new aggregator treats as its SVR proxy: new rounds stay hidden from such a proxy until a cutoff has passed, and settlement covers a cutoff of at most 300 s, as long as fewer than the aggregator's `maxSyncIterations` newer rounds (20 on NVDA's) are still hidden (settlement spec §4.1, C31).
