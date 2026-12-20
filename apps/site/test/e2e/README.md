# Site smoke (Playwright)

`bun run site:e2e` builds the site in live mode with `apps/site/env/devnet/.env.devnet` and runs
`smoke.spec.ts` against a local stack. Nothing here talks to a real chain or a real API.

## What runs

- **18701, anvil** (started by `stack.ts`, from `chain-setup.ts`): `DeployLocal` with NVDA, TSLA and SPY,
  Permit2 code, day 20782 (2026-11-25) listed for every token with its up/down open recorded by the keeper
  on a mock price source, and the trader (anvil account 1) funded with 10,000 USDG and CLSR. From 10:00 ET
  on, a block is mined every second, so block time follows the wall clock.
- **18702, the stub API** (started by `stack.ts`, `stub-api.ts`): the M5a routes the site calls, answered
  from anvil, with the M5a envelope and error codes, the EIP-3009 build, a relayer (anvil account 3, no
  role), `/v1/intents`, the stream (`closari.v1` subprotocol) and a loopback `POST /__control` that switches
  geo blocking, the relay, and a relay refusal.
- **18703, `vite preview`** of the live build, with the full security headers (started by Playwright).

`stack.ts` fails if the factory `DeployLocal` deploys differs from `VITE_CLOSARI_FACTORY` in
`env/devnet/.env.devnet`. The deployment is deterministic on a fresh anvil; if a contract or `DeployLocal`
change moves it, put the address the stack prints in that file.

The wallet is `wallet-shim.ts`: an EIP-6963 "Test wallet" injected with `addInitScript`. It answers
account and chain requests itself and forwards everything else to anvil through a function Playwright
exposes, so anvil's unlocked account signs and no key enters the page. Every test also fails on an
unexpected console error or any CSP violation.

## Running it

```sh
bun run site:e2e
```

Needs Foundry (`anvil`, `forge`) on the path and the contracts' `forge-std` submodule checked out
(`git submodule update --init`). Local runs use the installed Google Chrome (`channel: "chrome"`) and
never download a browser; CI (`site-e2e` job) installs Playwright's Chromium instead. The ports above
must be free: Playwright starts the stack and the preview itself and stops both at the end.

To poke at the stack by hand: `bun apps/site/test/e2e/stack.ts`, wait for `READY`, then use the API on
18702 and the RPC on 18701.

## Follow-up

When M5a lands (spec §13), switch this smoke from the stub to the real indexer and API on the M5a services
e2e harness, and keep the stub only as a unit-level fake.
