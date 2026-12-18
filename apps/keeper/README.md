# @closari/keeper

The Closari keeper (M4 spec `docs/superpowers/specs/2026-12-18-closari-m4-keeper-design.md`). It holds no role: everything it does, anyone can do. Each tick it reads the chain, plans the due actions and sends them one at a time:

1. opens (UPDOWN): `recordOpen` at tier A, B or C, `finalizeOpen`, `voidNoOpen`;
2. closes: `submitClose` with the Chainlink round, `finalizeClose`, `voidExpired`, then `settleMarkets`;
3. `FeeRouter.distribute` for every resolved market with fees, then `sweep` (untraded markets first, traded last), then `HousePool.processQueue`;
4. `listDay` for the next day once the earlier days are finished (or 2.5 h after the previous close, with an alert); early-close days only with `LIST_EARLY_CLOSE=true`;
5. pushes: its own `claimBounty`, `claimTreasury`, deferred LP payouts (`claimWithdrawal`) and trader claims (`claimMany`). A hot spare (`ACTION_DELAY_SECONDS` > 0) skips `processQueue`, `claimWithdrawal`, `claimMany` and `claimTreasury`, and acts on anything else only once it has been plannable for that many seconds.

Run: `bun run keeper` with the environment from `infra/shared-host/keeper.env.example` (all settings: spec §7). Tests: `bun test apps/keeper/test/unit`; end to end on anvil (needs `anvil` and `forge`): `bun run keeper:e2e`.
