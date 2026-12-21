# @closari/indexer

Ingests every Closari event into Postgres 16 + TimescaleDB (M5a spec `docs/superpowers/specs/2026-12-20-closari-m5a-indexer-api-design.md` §6): adaptive `eth_getLogs` paging, one transaction per page (rows, derived state, block hashes, cursor, `NOTIFY closari`), reorg repair within `REORG_WINDOW`, settlement proof bundles, and the monitor (§7).

Run: `bun run indexer` with the environment from `infra/shared-host/indexer.env.example` (`START_BLOCK` is required). `--reset` empties the chain tables after a redeploy; `--resync-from <block>` rewinds there. Tests: `bun test apps/indexer/test/unit`; with `TEST_DATABASE_URL`, `bun run services:test`.

## Archive RPC and settlement record levels

Every final day gets a settlement record (Chainlink round evidence), verified at level 2 from current chain state, or at level 3 at the settlement block when the primary RPC serves historical state.

- `RPC_ARCHIVE`: unset, the indexer probes the RPC at start. `true` or `false` overrides the probe. On chain 4663 an RPC without historical state refuses to start unless `RPC_ARCHIVE=false` is set explicitly (level 3 is expected there); the refusal names the variable and never the URL.
- A record that passed every check it ran but stopped below the expected level is built again with a backoff (5 minutes, doubling, at most every 6 hours), at most 8 times per day. The count is kept in `service_state` (`indexer.proofShort:<token>:<day>`), so a restart does not reset it. At the cap the day is no longer rebuilt and one warn alert, `proofLevelStuck:<token>:<day>`, is raised.
- The way back from the cap: a start on an archive RPC (`RPC_ARCHIVE=true`, or a probe that finds historical state) queues every capped day again and resolves their stuck alerts. To queue every short day again by hand, run `delete from service_state where key like 'indexer.proofShort:%'`.
- A day that stopped at level 2 only because the settlement block itself changed the feed's latest round or the token's state is final at level 2 with a note and is not rebuilt: the monitor raises `proofLevelSameBlock` (info for the feed, warn for the token state, whose void at the bell was not confirmed at level 3) instead of `proofLevelShortfall`.
