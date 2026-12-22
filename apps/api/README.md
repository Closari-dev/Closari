# @closari/api

The public API (M5a spec §8): one procedure set served by tRPC at `/trpc` and by a REST mirror at `/v1`, plus `WS /v1/stream`. Reads come from the indexer's database; quotes, claimable amounts and pool and staking state are read live at a pinned block. Builds return EIP-3009 or Permit2 typed data and calldata; the relayer sends signed buys only, with daily caps and a kill switch. On anvil's chain (31337) it refuses trades signed by anvil's ten public accounts, unless `RELAY_PUBLIC_TEST_ACCOUNTS=true` is set for a local test run. Geofence (a mitigation, not a defence), rate limits by IP and by API key tier, anonymous keys and EIP-712 stake links.

The tRPC router's type is exported for the site: `import type { AppRouter } from "@closari/api"`. Run: `bun run api` with `infra/shared-host/api.env.example`. Tests: `bun test apps/api/test/unit`; with `TEST_DATABASE_URL`, `bun run services:test` and `bun run services:e2e`.
