# @closari/indexer

Ingests every Closari event into Postgres 16 + TimescaleDB (M5a spec `docs/superpowers/specs/2026-12-20-closari-m5a-indexer-api-design.md` §6): adaptive `eth_getLogs` paging, one transaction per page (rows, derived state, block hashes, cursor, `NOTIFY closari`), reorg repair within `REORG_WINDOW`, settlement proof bundles, and the monitor (§7).

Run: `bun run indexer` with the environment from `infra/shared-host/indexer.env.example` (`START_BLOCK` is required). `--reset` empties the chain tables after a redeploy; `--resync-from <block>` rewinds there. Tests: `bun test apps/indexer/test/unit`; with `TEST_DATABASE_URL`, `bun run services:test`.
