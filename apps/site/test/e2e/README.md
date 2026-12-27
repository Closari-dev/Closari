# Site smoke (Playwright)

`bun run site:e2e` builds the site in live mode with `apps/site/env/devnet/.env.devnet` and runs
`smoke.spec.ts` against a local stack with a stub API. `bun run site:e2e:real` runs the same spec against the
M5a indexer and API (see "Against the real indexer and API" below). Nothing here talks to a public chain.

## What runs

- **18701, anvil** (started by `stack.ts`, from `chain-setup.ts`): `DeployLocal` with NVDA, TSLA and SPY,
  Permit2 code, day 20782 (2026-11-25) listed for every token by the keeper
  with mock Chainlink rounds, and the trader (anvil account 1) funded with 10,000 USDC and CLSR. From 10:00 ET
  on, a block is mined every second, so block time follows the wall clock.
- **18702, the stub API** (started by `stack.ts`, `stub-api.ts`): the M5a routes the site calls, answered
  from anvil, with the M5a envelope and error codes, the EIP-3009 build, a relayer (anvil account 3, no
  role), `/v1/intents`, the stream (`closari.v1` subprotocol) and a loopback `POST /__control` that switches
  geo blocking, the relay, and a relay refusal.
- **18707, the test network's gateway** (`apps/testnet`, started by `stack.ts`): the RPC and the faucet the site is
  built with. Every read the site makes goes through its allowlist. `testnet.spec.ts` trades with a fresh key and
  test money from the faucet. `waits.spec.ts` lets the node put everything off while each action is clicked and while
  the page loads (stub stack only). `without-staking.spec.ts` runs last: it removes the staking contract's code, as on mainnet
  before $CLSR exists, and trades, claims and uses the pool (stub stack only).
- **18703, `vite preview`** of the live build, with the full security headers (started by Playwright).

`stack.ts` fails if the factory `DeployLocal` deploys differs from `VITE_CLOSARI_FACTORY` in
`env/devnet/.env.devnet`. The deployment is deterministic on a fresh anvil; if a contract or `DeployLocal`
change moves it, put the address the stack prints in that file.

The wallet is `wallet-shim.ts`: an EIP-6963 "Test wallet" injected with `addInitScript`. It answers
account and chain requests itself and forwards everything else to anvil through a function Playwright
exposes, so anvil's unlocked account signs and no key enters the page. Every test also fails on an
unexpected console error or any CSP violation.

## Two templates

`template.ts` holds the order sizes. `site:e2e:real` lists the launch: one market a stock on the strike at the listing's
price, 3 USDC each, from `DeployLocal`'s launch profile (a pool of 100 USDC). `site:e2e` lists the factory's own
template, seven markets of 2,000 USDC, which the site must go on supporting. `CLOSARI_E2E_TEMPLATE` (`small` or `large`) runs either
suite with the other day.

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

## Against the real indexer and API

```sh
TEST_DATABASE_URL=postgres://postgres@127.0.0.1:<port>/postgres bun run site:e2e:real
```

`playwright.real.config.ts` starts `real-stack.ts` instead of `stack.ts`; the preview is the same.

- **18701, anvil**: `setupChain` with `settledDay`: the chain starts on 2026-11-24, which DeployLocal and the
  keeper list, open, close, settle and sweep, then the smoke's day as above. The indexer has a final day and
  its level-1 proof bundle to serve.
- **18706, the M5a API** (`openApi`, `StreamHub`, `serveApi`, as `apps/api/src/main.ts`), with a relayer key
  (anvil account 3) and `GEOFENCE_MODE=header`. The indexer runs alongside on a fresh database in the
  TimescaleDB test container (`TEST_DATABASE_URL`, as M5a's services tests), ticking every 500 ms.
- **18702, a loopback proxy** standing in for the production nginx: it sets `X-Real-IP` and forwards HTTP and
  the stream to 18706. Its `POST /__control` drives the real mechanisms: `geoBlocked` adds the trusted
  country header (`X-Closari-Country: FR`), `relayEnabled` sets or clears the relay's database pause flag (as
  `relay:pause` does), and `relayRefuse: "RELAY_FEE_CAP"` restarts the API with `MAX_FEE_GWEI=0`, so the relayer's
  fee cap is below any base fee.

Every scenario runs in both modes. The real run differs in two places, each noted in the spec: the settlement
page and the status row read the settled day (2026-11-24), and the indexer may lag a block or two. The real run
is not in CI (it needs Postgres, Foundry and a few minutes of chain setup); `site:e2e` stays the CI path.
On Windows Playwright ends the stack with a hard kill, so its database can outlive the run. The stack records the
name of the database it created in a state file in the OS temp folder, and the next start drops exactly that one;
it never drops other test databases.
