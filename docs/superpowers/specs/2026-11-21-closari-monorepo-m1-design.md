# Closari monorepo + M1 — design

_Date: 2026-11-21. Status: approved in brainstorming, pending written-spec review._
_Sources: `CLOSARI_Overview.md`, `CLOSARI_Backend.md` (incl. the 2026-11-18 audit log), `CLOSARI-Website-Handoff.zip` (START-HERE, AGENTS, Dashboard-Audit, DESIGN-AND-STATUS)._

## 1. Goal and scope

Set up the single Closari repository and deliver milestone **M1** of the Backend brief (§11):

- one Bun-workspace monorepo holding the existing website, the Foundry contracts, the shared TypeScript core and placeholders for the services;
- pinned toolchain and the §10 CI pipeline on GitHub Actions;
- `ExchangeCalendar`, `StockTokenAllowList` and `MarketFactory` implemented and tested, with mocks for every other contract;
- **all contract interfaces frozen** and their ABIs generated into `@closari/core`;
- OVH VPS infrastructure written, but not deployed.

**Out of scope for M1:** LMSR math and trading (M2), settlement and void accounting (M3), keeper/Hermes (M4), indexer/API (M5), MCP (M6), HousePool/FeeRouter/$CLSR (M7), security pass and launch (M8), any live deployment, any change to the website's design or behaviour.

## 2. Decisions taken

| Decision | Choice | Why |
|---|---|---|
| First sub-project | Monorepo + M1 | Every later milestone builds on M1's frozen interfaces |
| Code host / CI | GitHub (public repo `Panda-Dev-WEB3/Closari`), GitHub Actions | Matches §10 (Actions, Renovate) |
| Runtime target | OVH VPS (Docker Compose) | User's hosting choice |
| Repo layout | One Bun-workspace monorepo (option A) | ABIs flow from `forge build` into `@closari/core` with no cross-repo publishing |
| Package manager | Bun for everything, including the site | The site has three exact-pinned deps (react 19.2.0, react-dom 19.2.0, vite 7.2.2), so moving off pnpm is trivial; §10 requires `bun install --frozen-lockfile` |
| Media | Outside git, in a local media folder | ~180 MB of films, campaign and raster masters the site does not load |
| Web server | Caddy | SPA fallback and automatic TLS in a few lines |
| Licence | `SPDX-License-Identifier: BUSL-1.1` for the contracts since 2026-12-23 (was `UNLICENSED`) | Open question 12, decided by the user: M8 spec D50 |
| Void rule | The audit's 60-minute TWAP rule (lifetime window for guardian voids) | The audit log amends the Overview; interfaces must match it |

**GitHub access:** pushes use a per-repository deploy key with write access; repository settings are managed in the GitHub UI by the repository owner.

## 3. Repository layout

```
<repo root>                         (branch main)
  package.json                      Bun workspaces: apps/*, packages/*, contracts; exact versions only
  bun.lock  .bun-version  .foundry-version  .nvmrc
  DEPENDENCIES.lock                 forge-std commit, vendored-file sha256s, npm and CI pins; checked in CI
  AGENTS.md  CLAUDE.md              from the handoff, paths updated to this layout
  .claude/skills/closari-graphics/  from the handoff; media paths point at Closari-media
  contracts/                        Foundry project, package @closari/contracts
    foundry.toml                    solc 0.8.28, evm_version cancun, fuzz/invariant profiles
    lib/                            git submodule: forge-std only (Solady and the Pyth SDK come from npm, see §4)
    src/vendor/                     vendored Chainlink and Permit2 interface files, pinned in DEPENDENCIES.lock
    src/interfaces/                 frozen I*.sol (§4.1)
    src/                            ExchangeCalendar, StockTokenAllowList, MarketFactory, lib/StrikeMath
    test/                           unit, fuzz, invariant, fork; test/mocks/
    script/                         DeployLocal.s.sol (anvil only; factory address predicted from the deployer nonce)
    deployments/4663-assets.json    pinned token addresses + scan block
  packages/core/                    @closari/core
    src/abi/                        generated, typed `as const`
    src/calendar/                   NYSE 2026–27 tables, DST → UTC sessions
    src/strikes/                    TS reference for strike/edge generation
    scripts/abi.ts                  ABI write/check/freeze; scan-tokens.ts, chain-probe.ts, gen-vectors.ts
  apps/site/                        the website (moved, unchanged behaviour)
    src/  public/  index.html  package.json  vite config
    serve-preview.mjs
    verification/                   the handoff's check scripts (+ result JSON); screenshots live in media
  apps/{keeper,indexer,api,mcp,calendar,hermes}/   README placeholders only
  infra/
    docker-compose.yml              Caddy (site) now; Postgres/Timescale, Redis, services as commented stubs
    Caddyfile
    README.md                       VPS hardening + deploy runbook
  security/triage.md                static-analysis triage log (Slither; Aderyn retired, §7.1)
  docs/
    internal/                       git-ignored, local only: product briefs, handoff notes, implementation plans, ledgers
    superpowers/specs/              this file
  .github/workflows/                ci.yml, nightly.yml, deploy-site.yml
  .github/renovate.json
```

**Kept outside git, in a local media folder:** the original ZIP (untouched archive), `artwork/`, `art-source/`, `campaign/`, verification screenshots. `.gitignore` also excludes `*.zip`, `apps/site/dist/`, `contracts/out/`, `contracts/cache/`, `node_modules/`, `.env*`.

The site's runtime images and fonts are under `apps/site/public` and stay in git (about 4 MB), so the site builds from a clean clone.

## 4. Contracts (M1)

Solidity 0.8.28, Foundry 1.8.1, Solady for math, clones, safe transfers, safe casts, reentrancy guard, EIP-712, ECDSA and `Timelock`.

**Dependencies (as built).** Solady 0.1.26 and the Pyth SDK 4.3.1 (`IPyth`, `PythStructs`, `MockPyth`; the old Pyth GitHub repo lacks `parsePriceFeedUpdatesUnique`) come from npm at exact versions, locked by `bun.lock` and listed in `DEPENDENCIES.lock`. `forge-std` is the only git submodule. Chainlink `AggregatorV3Interface` and Permit2 `ISignatureTransfer`/`IEIP712` are vendored files under `contracts/src/vendor/`, each pinned by upstream commit and sha256 in `DEPENDENCIES.lock` (the Chainlink repo cannot be checked out on Windows: paths too long). `scripts/checks/check-deps.ts` enforces the pins.

### 4.1 Frozen interfaces

Copied from Backend §3 with the audit amendments, then frozen:

| Interface | Source |
|---|---|
| `IExchangeCalendar` | §3.1 |
| `IStockTokenAllowList` | §3.2 (incl. `Asset` struct) |
| `IMarketFactory` | §3.3 (incl. `DayInfo` snapshot fields `openTs`, `closeTs`, `pythId`, `clFeed`; `setSkip`; `guardianVoid`) |
| `ILMSRMarket` | §3.4 (incl. `TradeIntent`, the `ClaimDeferred` event) |
| `ISettlementOracle` | §3.5 (phase-safe `clRoundId`, `VoidReason` incl. `GUARDIAN`) |
| `IHousePool` | §3.7 (incl. `depositWithAuthorization` with `salt`) |
| `IFeeRouter` | §3.8 |
| `IClsrStaking` | §3.9 |
| `IStockToken` | ERC-8056 subset: `uiMultiplier`, `newUIMultiplier`, `effectiveAt`, `oraclePaused` |
| `IUSDG` | EIP-3009 (`receiveWithAuthorization`, `cancelAuthorization`, `authorizationState`) + EIP-2612 `permit` |

Additions made for M1's needs and frozen with the rest: `IMarketFactory` `hasMarkets`, `predictMarket`, `template`, `setListingBounty`, `listingBounty` and events `MarketSkipped`, `GuardianVoided`, `TemplateSet`, `SkipSet`; `ILMSRMarket` `config()`, `state()`; `IHousePool` `maturedQueuePending()`; external `IStockToken`, `IBeacon`, `IUSDG`.

After M1, changing an interface needs an "Interface change" entry appended to this spec, stating the reason and which milestones it affects, followed by `bun run abi:write && bun run abi:freeze && bun run abi:check`.

### 4.2 ExchangeCalendar

- Stores `Session {openTs, closeTs}` per `dayId`. A day with no session is closed.
- `setSessions` is `onlyTimelock`. It checks `openTs < closeTs`, `closeTs − openTs ∈ {12_600, 23_400}` and `openTs` within `dayId`'s UTC day, and reverts for any `dayId` that `factory.hasMarkets(dayId)` reports as listed.
- **Calendar ↔ factory cycle:** the calendar takes the factory address as a constructor immutable. CREATE2 cannot break this cycle, because each contract's initcode would contain the other's address. Instead the factory address is predicted from the deployer's nonce (`vm.computeCreateAddress`) and the factory deploys last; `DeployLocal.s.sol` and the test fixture assert the prediction. The mainnet deployment method is decided in M8 (see Cross-milestone obligations).
- `prevTradingDay(dayId, maxLookback)` walks back over closed days within the bound. `listDay` calls it once: only the trading day directly before counts (§4.4, check 10, as amended).

### 4.3 StockTokenAllowList

- Immutables: `BEACON` (`0xe10b6f6b275de231345c20d14ab812db62151b00`) and `PROXY_CODEHASH`. In the deploy script, `PROXY_CODEHASH` is read from the NVDA token (`0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec`) and passed in at construction.
- `isGenuine(token)`: `token.codehash == PROXY_CODEHASH && IBeacon(BEACON).implementation() != address(0)`.
- `setAsset` is `onlyTimelock`. It requires `isGenuine` and `AggregatorV3Interface(clFeed).decimals() == 8`.

### 4.4 MarketFactory

- **Checks in `listDay`, in order** (each with its own custom error):
  1. not listing-paused;
  2. the asset is listed and genuine;
  3. a session exists;
  4. `block.timestamp < closeTs − 600 − 3600` (superseded: since 2026-12-23 `block.timestamp + 3600 < openTs`, Chainlink settlement design C37);
  5. the (token, dayId) has not been listed;
  6. not skipped;
  7. `!oraclePaused()`;
  8. no pending multiplier change with `effectiveAt ≤ closeTs + 3600`;
  9. the pool has no matured, unprocessed queue (since 2026-12-22 also: its deposits are not frozen, else `SweepsPending`, Chainlink settlement design C34);
  10. the reference walk looks back up to 3 trading days: a listed day that is not final reverts `PreviousDayNotFinal`; a final day with `dayVoid == NONE` gives the reference; a voided or unlisted day is skipped (superseded 2026-12-22 by the Chainlink settlement design §8 and C15: the reference is always the proxy's latest round; the trading day directly before must be final if it was listed, and its close only bounds the answer by a factor of 2). If no reference is found, `refPythUpdate` is parsed and must have `|publishTime − now| ≤ 120 s` and `conf/price ≤ 0.5%`.
  11. at least one template market opens, else `NoMarketsOpened` (see Interface change log).
- **Snapshots into `DayInfo`:** `createdTs`, `openTs`, `closeTs`, `pythId`, `clFeed`, `multiplierSnapshot = uiMultiplier()` and `refPrice8`. Nothing in `DayInfo` is re-read later (I17).
- **Reference price:** `ref = prevClose.price8 × currentMultiplier / prevSnapshot`. This is the factory's one allowed use of a multiplier in arithmetic, together with `_toTokenTerms` in M3 (I11). Superseded 2026-12-22 by the Chainlink settlement design §8 and C32: the reference is always the Chainlink proxy's latest round, a token price, which a share split does not move. No multiplier appears in contract arithmetic.
- **Strikes** come from `lib/StrikeMath.sol`: `roundHalfUp(ref × (10_000 + k) / 10_000, tickPrice8)`. Duplicates collapse, and the result must be strictly increasing. RANGE uses `edgeBps`, giving `n = edges + 1` buckets. UPDOWN has no edge at listing.
- **Clones:** `LibClone.cloneDeterministic(marketImpl, keccak256(abi.encode(token, dayId, index)))`, then `initialize(Config, pool, oracle, router, staking)`. Each market gets `budget` from its `Asset` field for its kind and `b = floor(budget × 1e18 / (lnWad(n) + 1))`.
- **Budgets:** for each template index, the factory calls `pool.allocate(predicted, budget)` inside `try`/`catch`, using the predicted clone address. Only if that succeeds does it deploy and initialise the clone. A refused allocation leaves no clone, and that index stays empty. Indices are positional, so every address remains predictable. The rest of the day still lists. (Since 2026-12-22 `ReserveCapExceeded` and `QueueFirst` revert the whole listing instead, and the day stays listable: Chainlink settlement design C33.) A view `predictMarket(token, dayId, index)` exposes the addresses before listing.
- **First listing of a token** (no previous trading day was ever listed): this follows the same `refPythUpdate` path as the more-than-3-days case.
- **Admin functions:**
  - `setTemplate` (`onlyTimelock`): at most 8 ABOVE strikes and at most 8 buckets; bps sorted strictly increasing.
  - `setListingPaused` and `setSkip` (`onlyGuardian`): they only stop new listings.
  - `guardianVoid` (`onlyGuardian`): requires `isMarket(m)` and `block.timestamp < haltTs` (since 2026-12-23 the session's open, Chainlink settlement design C36), then calls `market.voidMarket(GUARDIAN)`.
- **Bounty:** `router.creditBounty(msg.sender, LISTING_BOUNTY)` once per (token, dayId).
- **`hasMarkets(dayId)`:** set on the first listing of that day. The calendar reads it.
- **Launch template:** `strikeBps = [-500,-200,-100,100,200,500]`, `edgeBps = [-200,-50,50,200]`, `upDown = true`. That is 8 markets per token per day. Superseded by the Chainlink settlement design C13: `strikeBps = [-500,-300,-150,150,300,500]`, `edgeBps = [-150,150]`, no UP/DOWN, 7 markets per token per day.

### 4.5 Mocks (`test/mocks/`, never deployed to 4663)

| Mock | Behaviour needed in M1 |
|---|---|
| `MockMarket` | Implements `initialize` and `voidMarket`. Records its config so tests can assert snapshots |
| `MockHousePool` | `allocate` can be told to refuse. Settable "matured queue pending" flag |
| `MockFeeRouter` | Records `creditBounty` calls |
| `MockSettlementOracle` | Settable final/non-final close results per (token, dayId) |
| `MockPyth` | Returns configured price feeds for `parsePriceFeedUpdates*`. Charges a configurable update fee |
| `MockStockToken` | Settable `uiMultiplier`, `newUIMultiplier`, `effectiveAt` and `oraclePaused`. Same proxy shape for codehash tests where possible |
| `MockAggregator` | Settable decimals, description and rounds |
| `MockUSDG` | ERC-20 with freeze and pause switches (used from M2 on, but defined now) |

### 4.6 Roles

- **Timelock:** Solady `Timelock`, 48 h in production and a short delay on anvil. Its proposer and executor is a multisig address passed to the deploy script.
- **Guardian:** an address passed to the deploy script.
- **Deployer:** holds no roles after deployment. A post-deploy test checks this.
- **No contract in M1 holds or moves USDG**, apart from the factory calling `pool.allocate`.

## 5. `@closari/core`

- **ABIs.** `scripts/abi.ts write` reads `contracts/out/**.json` for every `I*.sol` and deployable contract and writes `src/abi/*.ts` as `as const`, so viem types follow. A CI check fails if the generated files differ from a fresh generation.
- **Calendar.** `src/calendar/` holds the NYSE 2026–2027 holiday and early-close tables from Overview §11 and Backend §1. It computes `openTs`/`closeTs` in UTC with DST via `Intl` (America/New_York), along with `dayId`, `haltTs = closeTs − 600` (since 2026-12-23 `haltTs = openTs`, Chainlink settlement design C36), and the fee-ramp start `haltTs − 1800`.
- **Strikes.** `src/strikes/` is a bigint TS reference of `StrikeMath`. A shared JSON vector (`contracts/test/vectors/strikes.json`) is produced from it and checked by both `bun test` and a Foundry test that reads it with `vm.readFile`.

## 6. Website move

- Move the handoff's `site/` into `apps/site/` with source, public and config unchanged. Delete `pnpm-lock.yaml` and `pnpm-workspace.yaml`. Generate `bun.lock` at the root. Keep the scripts `dev`, `build` and `preview`.
- Root scripts: `bun run site:dev`, `site:build`, `site:preview`.
- **Verification:** `apps/site` builds with `bun run site:build`. `serve-preview.mjs` serves the build. The landing page and `/terminal/nvda` load. The handoff's `verification/*` scripts that need Playwright are run once locally and their results recorded; they are not added to CI in M1.
- The `docs/` and `.claude/` paths in AGENTS.md and CLAUDE.md are updated. The private briefs stay outside `apps/site/public` and `dist` (per AGENTS.md).

## 7. CI and VPS

### 7.1 `ci.yml` (push and PR)

1. `forge fmt --check`, `bun run lint`, `bun run typecheck`
2. `forge build --sizes`. Fails if any contract is over 24 KB
3. Unit, fuzz (10k runs) and invariant (1,000 × 200) tests
4. Fork tests on 4663. `RPC_4663` is a repository secret, defaulting to `https://rpc.mainnet.chain.robinhood.com`. The public RPC serves state only for recent blocks, so fork tests pin `FORK_BLOCK` only when it is set (which needs an archive RPC in `RPC_4663`) and otherwise run at `latest`
5. `forge coverage`, 95% or more for line and branch coverage on `src/` (mocks and scripts excluded)
6. Slither (`--fail-medium`). Any high or medium finding fails the run unless it is listed in `security/triage.md`. Aderyn was retired upstream (its repository is archived as "Retired and no longer maintained"; the npm package and binaries are withdrawn), so CI runs Slither only. `scripts/checks/check-aderyn.ts` is kept for a supplied report. **M8 must choose a second static analyser.**
7. `forge snapshot --check`. Fails on a gas regression over 5%
8. Grep tests: `uiMultiplier`/`multiplierSnapshot` in arithmetic only where allowed (I11; since 2026-12-22 nowhere in `contracts/src`, Chainlink settlement design C32). The banned words from Overview §14 must not appear in identifiers or API strings
9. Gitleaks. The forge-std submodule commit, vendored-file hashes and npm pins must match `DEPENDENCIES.lock`. The ABI-generation diff must be clean
10. `bun run site:build`

Every action is pinned by commit SHA. `nightly.yml` runs 50k invariant runs. Renovate opens PRs weekly and nothing auto-merges.

### 7.2 OVH VPS

- **`infra/docker-compose.yml`:** a Caddy service serving the built `apps/site/dist` with `try_files {path} /index.html` and automatic TLS for a domain set in `.env`. Postgres 16 + Timescale, Redis and the service containers are present as commented stubs for M4–M6.
- **`infra/README.md`:** hardening (SSH keys only, a non-root `deploy` user, ufw allowing 22/80/443, unattended upgrades, fail2ban) and the deploy runbook.
- **`deploy-site.yml`:** `workflow_dispatch` only. It builds the site and rsyncs over SSH using `VPS_HOST`, `VPS_USER` and `VPS_SSH_KEY` secrets, then reloads Caddy. **It does not run until the user adds the secrets and triggers it.**

### 7.3 GitHub

Public repo `Panda-Dev-WEB3/Closari`. Repository settings: branch protection on `main` (CI required, no force pushes) and Renovate enabled.

## 8. Tests (M1 acceptance)

| Area | Tests |
|---|---|
| Calendar | Early closes 2026-11-27 and 2026-12-24. DST edges 2026-11-01 and 2027-03-14. Rejection of wrong lengths, out-of-day sessions and `openTs ≥ closeTs`. Lock on listed days. `onlyTimelock`. `prevTradingDay` across weekends and holidays |
| Strikes | All 12 assets from the shared vector. Round-half-up at tick boundaries. Duplicate collapse. Strictly increasing. Multiplier rescale (superseded 2026-12-22 by the Chainlink settlement design C32: the close is never rescaled) |
| AllowList (fork) | `isGenuine` true for NVDA, SPY and SOXX; false for USDG and for a look-alike made by `vm.etch`-ing NVDA's 283-byte proxy code with a different embedded beacon (SBXSTK and ACME are not deployed by the stock-token factory and have no known address). Each launch feed has `decimals() == 8` and `description()` of `"RH<TICKER> / USD"` or `"Robinhood <TICKER> / USD"` (six launch feeds use the latter) |
| `listDay` refusals | One test per check in §4.4, plus the second-listing refusal |
| `listDay` success | Predicted addresses match. `DayInfo` snapshot fields are unaffected by later timelock edits (I17). 8 markets with the right `Config`/`b`. Refused budget skips only that market. Bounty credited once. `hasMarkets` is set |
| Roles | Every external function is called by timelock, guardian and an arbitrary account, and the expected ones revert |
| Fuzz | Strike generation vs the TS reference over random refs, ticks and bps. Random session validity |
| Fork, environment | 4663 accepts Cancun bytecode (deploy a contract that uses `MCOPY`/`TSTORE`) |
| TS (`bun test`) | Calendar sessions match the on-chain vectors. Strike reference matches the vector. Generated ABIs match `forge inspect` |
| Deploy | `DeployLocal.s.sol` (`CLOSARI_LOCAL_DEPLOY=true`) on anvil, and on an anvil fork of 4663 with mocks: calendar seeded, assets set, `listDay` succeeds. Post-deploy: the deployer holds no role |

## 9. Definition of done

1. The repo is pushed to GitHub and every `ci.yml` job is green on `main`.
2. All interfaces in §4.1 are committed and frozen.
3. `@closari/core` exports typed ABIs and the calendar and strike references.
4. `apps/site` builds and serves the landing page and `/terminal/nvda`.
5. `contracts/deployments/4663-assets.json` holds the sixteen pinned launch symbols (incl. SOXX), with the scan block. SBXSTK and ACME have no known address (§8).
6. The anvil deploy script runs end to end.
7. `infra/` and `deploy-site.yml` exist. Nothing is deployed.

## 10. Prerequisites and risks

- **Bun** is not installed. It comes from the official installer, needs the user's approval, and the version is pinned in `.bun-version`.
- **GitHub access** via the repository's deploy key (see §2).
- **Public-RPC rate limits** may throttle fork tests in CI. If so, a paid RPC URL goes into `RPC_4663`.
- **Two unconfirmed (U) facts are checked live in M1:** that 4663 accepts Cancun, and that SBXSTK/ACME are not genuine (resolved: they are not deployed by the stock-token factory, so the look-alike etch test replaces them, §8). If either result differs from the brief, work stops and the finding is reported before the design is changed.
- **Windows host:** Slither runs in CI (Linux). Locally it runs in Docker if needed.

## Cross-milestone obligations

Found in the M1 final review. Each later milestone must honour these; the M1 factory relies on them.

1. **M3 oracle:** it must finalise close results for listed days with zero or partially created markets. Otherwise the factory's reference walk (§4.4, check 10) reverts `PreviousDayNotFinal` and blocks listing for the next 3 trading days (since 2026-12-22 for the next trading day only, Chainlink settlement design C15). — done in M3: the oracle finalises any listed day's close independently of how many markets exist (SettlementOracle.submitClose/finalizeClose/voidExpired); SettlementE2E lists the next day from it.
2. **M3 `settleMarkets`:** it must skip `address(0)` entries in `DayInfo.markets`, and must treat `resolve`/`voidMarket` on an already-final market (for example after `guardianVoid`) as a no-op, so batches do not revert. — done in M3: settleMarkets skips address(0) and any market not in Trading before calling it (SettlementOracleSettle.test_settle_skipsEmptyAndFinal_batchBountyOnce).
3. **M7 pool:** refusals in `allocate` must revert with a non-empty custom error and must never wrap a gas-starved inner failure into one, because the factory treats empty revert data as `AllocationFailed` (and reverts the listing) while any non-empty revert skips the market. — done in M7: every HousePool.allocate refusal is a named error (BudgetTooLarge, ReserveCapExceeded, QueueFirst, ZeroAmount, AlreadyAllocated, NotFactory), and a reverting USDG transfer bubbles its raw revert data, so an out-of-gas transfer stays empty (HousePool.test_allocate_emptyTokenRevert_staysEmpty, PoolIntegration.test_emptyTransferRevert_failsTheListing).
4. **M7 router:** `creditBounty` must never revert for an insufficient balance. It accrues a debt or caps the amount instead, so `listDay` and settlement cannot halt (I14). — done in M7: FeeRouter.creditBounty credits min(amount, bountyFund − bountyOwedTotal) with no external call and drops any shortfall (FeeRouter.testFuzz_creditBounty_neverReverts, test_creditBounty_emptyFund_creditsZero_neverReverts).
5. **`CA_AFTER = 3600`** must be identical in the factory, the market and the oracle. Move it into a shared constants library when M2 adds the market. — done in M2: `src/lib/Constants.sol` defines `CA_AFTER` once, and the factory and the market both read it.
6. **M2 market implementation:** block `initialize` on the implementation contract itself (its constructor marks it initialised). — done in M2: the `LMSRMarket` constructor sets `_core.initialized = true`, so `initialize` on the implementation reverts `AlreadyInitialized`.
7. **Deploy ordering:** the pool, oracle and router take the nonce-predicted factory address, and the factory deploys last (§4.2). The M8 script deploys and initialises the Timelock atomically, with a 48 h delay. — M7: the test Fixture and DeployLocal deploy calendar, allow-list, pool, router, oracle, factory and assert every prediction.
8. **Gas:** `listDay` measured 4.04M with mock markets (`security/triage.md`). Re-measure with the real `LMSRMarket` in M2 for the keeper's gas budget. — done in M2: re-measured with real `LMSRMarket` clones in the `security/triage.md` "Gas (M2)" section.
9. **M8 deploy:** `PriorMath` is a linked library (`raw`, `floorNormalize`, `liquidity` are public, to keep `MarketFactory` under 22 KB). The mainnet script must deploy it and link it into `MarketFactory`; `forge script` runs need `--sender`.

## Open decisions before M2/M7

- **(a) LMSR opening price (final-review #6).** Markets open at uniform prices. ABOVE ±2% and ±5% open at 0.50 against true chances of about 0.25 and 0.05, and the reviewer estimates about 1.8 budgets per token per day lost to the first arbitrageurs. Options: a factory-seeded prior (a `Config` change), near-money strikes only, or listing before the open only. Owner: the product owners. Must be decided before M2 freezes market initialisation.
- **(b) Listing vs. sweep ordering before M7.** Either a pool view such as `pendingSweeps()`, or a keeper rule to list only after the previous day's sweeps and `processQueue`. — decided 2026-12-18: distribute every resolved market's fees, then sweep, then processQueue, then listDay. Distribute-first is enforced on chain: the pool refuses to sweep a resolved market whose fees are still in its escrow (`HousePool.FeesFirst`), so every fee is in the pool before deposits reopen. The rest is a keeper rule with no new on-chain gate. The chain already refuses listDay while a matured withdrawal waits (HousePool.maturedQueuePending: a request made before the last traded sweep, or at least 24 hours old), and a stricter gate would let one stuck sweep block every listing (M7 spec §2).
- **(c) Early-close days.** No listing until the 13:00 feed behaviour is confirmed. Enforce it with guardian `setSkip` or in the M4 keeper. — decided 2026-12-18 (M4): the keeper does not list a session shorter than 6 h 30 min unless `LIST_EARLY_CLOSE=true`; the guardian's `setSkip` remains the on-chain block.
- **(d) Pyth reference on the listing path.** The reference is caller-chosen within 120 s (the non-Unique parse). Document it as accepted, or switch to the Unique parse in M3. — decided 2026-11-22: kept as is (caller-chosen within 120 s); accepted risk recorded in security/triage.md.
- **(e) VPS.** Before M4, remove the `deploy` user from the `docker` group (use a forced-command/rrsync key) and add required reviewers to the `production` environment.

## Interface change log

### 2026-11-21 — IMarketFactory.TooEarly(uint32 dayId)
- Change: new error; `listDay(D)` reverts until the previous trading day's close has passed (no bound if no session exists in the prior 10 days).
- Why: review found that any caller could list far-future days with a stale Pyth reference, lock the calendar early, tie up pool budget and collect bounties. The Overview intends day D to be listed right after D−1 settles.
- Affects: M4 keeper (`listDay` job already runs after D−1 is final); M8 deploy scripts.

### 2026-11-21 — IMarketFactory.NoMarketsOpened(address token, uint32 dayId)
- Change: new error; `listDay` reverts `NoMarketsOpened` when every template market is skipped. The whole transaction reverts, so `createdTs`, `hasMarkets` and the listing bounty roll back and the day stays listable.
- Why: final-review finding #1a. A listing that opened nothing still paid the bounty, set `hasMarkets` (locking the calendar day) and blocked a retry, for example after a transient pool refusal or a budget misconfiguration.
- Affects: M4 keeper (treat `NoMarketsOpened` as retryable once the cause is fixed); M4 indexer (no `DayListed` for such a day).

### 2026-11-21 — IMarketFactory skip reason 5 (documentation of skip reason 5)
- Change: NatSpec only, no ABI change. `MarketSkipped(token, dayId, index, 5)`: the UPDOWN market is not listed when `block.timestamp >= openTs`.
- Why: final-review finding #2. An UP/DOWN market prices the move from the open; listing it after the open lets buyers trade on an already-known direction.
- Affects: M4 keeper and indexer (new skip reason value); M2 market (UPDOWN markets always have `createdTs < openTs`).

### 2026-11-21 — ILMSRMarket fee views and pullFees; IFeeRouter.fundBounty and bountyBalance
- Change: `ILMSRMarket` adds `feeEscrow()`, `feesPaid(address)`, `feesByBuilder(address)`, `builderFeesTotal()` and `pullFees() returns (uint256 amount)` (only the router, only when `state == Resolved`; transfers `feeEscrow` to the router; a second call returns 0). NatSpec on `sweep`/`Swept`: under the pull model `sweep` does not move fees, and `Swept.feesToRouter` reports fees already pulled, which may be 0. `IFeeRouter` adds `event BountyFunded(address indexed from, uint256 amount)`, `fundBounty(uint256)` (anyone; pulls USDG from the caller into the bounty balance) and `bountyBalance()`.
- Why: final-review finding #3. Backend §3.8 says "distribute pulls feeEscrow from a resolved market", but the frozen interfaces had no way for the router to read or pull a market's fees or builder attribution, and no way to fund the bounty balance that `creditBounty` draws on.
- Affects: M2/M3 market (implements the views and `pullFees`), M7 router (`distribute` calls `pullFees`; implements `fundBounty`/`bountyBalance`), M4 keeper and indexer (new event). No M1 contract calls these; `MockMarket` is unchanged.
- M4 note (2026-12-18): `pullFees` emits no event by design; `FeeRouter.distribute`, its only caller, emits `Distributed` in the same transaction, and indexers read that (M4 spec §2).

### 2026-11-21 — M2: ILMSRMarket Config/errors/views, IStockTokenAllowList.Asset.volBps, IMarketFactory fees
- Change: `ILMSRMarket.Config` adds `priorWad`, `baseFeeBps`, `rampMaxBps`; `ILMSRMarket` adds trading errors and the views `cumulativeAt(uint64)` and `checkpoints()`. `IStockTokenAllowList.Asset` adds `uint16 volBps` (required in [25, 2000] when listed). `IMarketFactory` adds `setFees(uint16,uint16)`, `fees()`, `FeesSet`, `BadFees`. `Constants.B_MIN` is now 100 shares (no ABI change).
- Why: open decision (a), decided 2026-11-21 as a seeded opening price from per-asset volatility, with worst-case loss ≤ budget (M2 spec §3). Fee parameters are snapshotted per market (I9). The accumulator views feed the M3 void price.
- Affects: M3 (reads checkpoints; implements settlement), M4 keeper/indexer (new Config fields, FeesSet), M5 API (quotes use the prior-seeded state), M8 deploy (volBps and fee values).

### 2026-11-22 — ISettlementOracle: finalizeOpen, bounties, errors and events (M3)
- Change: adds `finalizeOpen(address,uint32)`, `setBounties(uint96,uint96,uint96)` (onlyTimelock, each ≤ 5 USDG), `bounties()`, events `OpenFinal` and `BountiesSet`, and 14 custom errors (`NotListed`, `TooEarly`, `TooLate`, `AlreadyFinal`, `TierNotHigher`, `WrongFeed`, `InsufficientFee`, `NotFinal`, `NoUpDownMarket`, `BadOpen`, `PhaseMismatch`, `BadRound`, `NotTimelock`, `BountyTooHigh`). No existing signature changes.
- Why: the open uses the same tier precedence as the close, so a tier B/C open needs a finalisation call after the improvement window (M3 spec §9.4); bounties are timelocked parameters (§9.5).
- Affects: M4 keeper (calls `finalizeOpen` 30 min after a B/C open; reads `OpenFinal`), M4 indexer, M8 deploy (sets bounties through the timelock).

### 2026-11-22 — ILMSRMarket: claimable, finalInfo and settlement errors (M3)
- Change: adds `claimable(address) view returns (uint256)`, `finalInfo() view returns (uint8 winner, uint8 voidReason, uint256[] voidPricesWad)`, and errors `NotFactory`, `NotRouter`, `NotFinal`, `NotResolved`, `AlreadySwept`, `BadReason`, `TooEarly`. No existing signature changes.
- Why: the UI, API and keeper need what an account can claim and the final outcome without replaying events (M3 spec §6–§7).
- Affects: M4 indexer and API, M5 web app.

### 2026-12-18 — IHousePool: claims, limits, views, errors and events (M7)
- Change: adds `claimWithdrawal()`, `setLimits(uint16,uint16,uint16)` (onlyTimelock; hard caps 200 / 5,000 / 100 bps), `limits()`, `tradedLiveMarkets()`, `owedWithdrawal(address)`, events `WithdrawDeferred` and `LimitsSet`, and 16 custom errors (`NotFactory`, `NotMarket`, `NotRouter`, `NotTimelock`, `AlreadyAllocated`, `BudgetTooLarge`, `ReserveCapExceeded`, `QueueFirst`, `DepositsFrozen`, `FirstDepositTooSmall`, `PoolInsolvent`, `Slippage`, `InsufficientFreeCash`, `MarketsTrading`, `BadLimits`, `ZeroAmount`). No existing signature changes.
- Why: refused LP payouts are kept owed and claimed later; the caps are timelocked parameters; every `allocate` refusal needs a named error (M1 obligation 3); the keeper needs `tradedLiveMarkets` to know when `processQueue` can run (M7 spec §3, §7).
- Affects: M4 keeper (sweep, then `processQueue`, then `listDay`), M4 indexer (`WithdrawDeferred`), M5 app (LP screens), M8 deploy (limits through the timelock).

### 2026-12-18 — IHousePool.claimWithdrawal(address) and WithdrawClaimed (M7)
- Change: `claimWithdrawal()` becomes `claimWithdrawal(address receiver)`: anyone may call it, and it pays `owedWithdrawal[receiver]` to `receiver`; nothing owed returns without reverting; a transfer refused again stays owed (`WithdrawDeferred`). Adds `event WithdrawClaimed(address indexed receiver, uint256 assets)`. `withdrawInstant` no longer defers: a refused payout reverts the whole call, since the caller picked the receiver and can retry. Only `processQueue` defers.
- Why: under the caller-pays form, a receiver contract that cannot call the pool would never collect a deferred payout and its funds would be stranded. The push form matches `FeeRouter.claimBounty(address)` and `claimBuilder(address, address[])`.
- Affects: M4 keeper (may push deferred payouts), M4 indexer (`WithdrawClaimed`; a claim refused again re-emits `WithdrawDeferred` for an amount already owed, so read `owedWithdrawal(receiver)` instead of summing events), M5 app (LP screens).

### 2026-12-18 — IFeeRouter: treasury, bounty debts, errors and events (M7)
- Change: adds `claimTreasury()`, `setTreasury(address)` (onlyTimelock, non-zero), `bountyOwed(address)`, `bountyOwedTotal()`, events `BountyCredited`, `BuilderClaimed`, `TreasuryClaimed`, `TreasurySet`, `PayoutDeferred`, and errors `UnknownMarket`, `NotSettlementSource`, `NotTimelock`, `ZeroAddress`. `bountyBalance()` keeps its meaning: what can still be credited. No existing signature changes.
- Why: `creditBounty` caps at the uncommitted fund and never reverts (M1 obligation 4); the treasury share accrues and is pulled; refused payouts stay owed (M7 spec §4).
- Affects: M4 keeper (claims bounties), M4 indexer, M8 deploy (treasury multisig).

### 2026-12-18 — IClsrStaking: tiers, pending lot, errors and events (M7)
- Change: adds `setTiers(uint256[3])` (onlyTimelock, `0 < t1 < t2 < t3`), `pendingOf(address) returns (uint256 amount, uint64 since)`, event `TiersSet`, and errors `NotTimelock`, `BadTiers`, `InsufficientStake`, `ZeroAmount`. No existing signature changes.
- Why: tier thresholds are timelocked values; the app shows the lot still warming up (M7 spec §6).
- Affects: M5 app (staking screen), M8 deploy (tiers through the timelock).

### 2026-12-20 — M5a: no interface change

The indexer, API and monitor (M5a) read the frozen interfaces and the full contract ABIs as they are. No `I*.sol` file changed; `contracts/interfaces.lock.json` is untouched. Test-only devnet tooling changed: `MockUSDG` gained `setFacetRemoved(bool)` and `FacetNotFound()` (both EIP-3009 calls revert while removed) and `MockERC1271` was added.

### 2026-12-20 — M5b: no interface change
- Change: none. The wallet-connected site (`apps/site`) reads the frozen interfaces and generated ABIs from `@closari/core` and calls only existing functions; no contract, interface or ABI file is edited, and `abi:check` is unchanged.
- Why: M5b is a client of the contracts and of the M5a API. The two recovery pages list existing exits only (market `claim`, pool `withdrawInstant`, `requestWithdraw`, `processQueue`, `claimWithdrawal(receiver)`, staking `unstake`, the oracle's permissionless fallbacks).
- Affects: nothing in M1 to M4 or M7. M5a: the site relies on its API shapes (quote, build, relay, status, keys); M8: deploy steps set the live build variables and use the nginx header file the build writes.

### 2026-12-21 — ISettlementOracle: Chainlink close round, no Pyth, no tiers, no opens

- Change: replaces `submitClose`, `finalizeClose`, `recordOpen`, `finalizeOpen`, `voidNoOpen` and `openResult` with
  `settleClose(address token, uint32 dayId, uint80 roundId)`; `PriceResult` and `Tier` become `CloseResult`
  (`price8`, `roundId`, `updatedAt`, `final_`, `dayVoid`); `closeResult` returns it; events `CloseSubmitted`,
  `CrossCheck`, `OpenRecorded` and `OpenFinal` are replaced by `CloseSettled`; `DayFinal` stays; `setBounties`,
  `bounties` and `BountiesSet` lose the open bounty; `VoidReason` appends `STALE` and retires `CONF_WIDE`,
  `DIVERGENCE` and `NO_OPEN` (values kept); errors `TierNotHigher`, `WrongFeed`, `InsufficientFee`,
  `NoUpDownMarket` and `BadOpen` are removed. Every function is non-payable.
- Why: the user chose Chainlink as the only settlement source on 2026-12-21 (Chainlink settlement spec C1). The
  close is the last proxy round at or before the bell, final at once; UP/DOWN is removed because a ±0.5% open makes
  it void too often (spec §5).
- Affects: M3 oracle and tests, M4 keeper (settle with a round hint; no opens, no finalise), M5a indexer and API
  (events, bundles, status), M5b settlement page, M6 settlement tools and rule text, M8 replay, deploy and launch
  check.

### 2026-12-21 — IMarketFactory: Chainlink listing reference, tie band snapshot, template without UP/DOWN

- Change: `listDay(address token, uint32 dayId)` is non-payable and takes no price data; `DayInfo` drops `pythId`
  and adds `tieBandBps` and `refRoundId`; `DayListed` adds `refRoundId`; `setTemplate`, `template` and `TemplateSet`
  drop `upDown`; errors `ReferenceUpdateRequired`, `InsufficientFee`, `WrongFeed` and `ReferenceConfidenceTooWide`
  are removed and `ReferenceStale(uint256)` is added; skip reason 5 is retired and reason 6 (RANGE bucket narrower
  than three tie bands) is added; `Kind.UPDOWN` is reserved and never listed.
- Why: the bootstrap reference comes from the proxy's latest round with staleness and scale guards; the band is
  snapshotted so a timelock change never moves a listed day (I17) (spec §6, §8).
- Affects: M4 keeper (listing without a reference fetch), M5a indexer (`DayListed`, skips, `dayInfo`), M5b site and
  M6 tools (no UP/DOWN), M8 deploy, launch batch and manifest.

### 2026-12-21 — ILMSRMarket: open reference removed

- Change: removes `setOpenReference(int64,uint64)` and the errors `AwaitingOpen`, `OpenAlreadySet` and `NotUpDown`;
  `checkpoints()` keeps its shape with `ts[1]` always 0; `Config.kind == UPDOWN` is rejected as `BadConfig`.
- Why: UP/DOWN markets are removed (spec §5).
- Affects: M3 oracle (no open push), M5a indexer (no open checkpoint), M5b and M6 (no UP/DOWN views).

### 2026-12-21 — IStockTokenAllowList: Asset without Pyth, with a tie band

- Change: `Asset` drops `pythId` and `budgetUpDown` and adds `uint16 tieBandBps` (§10.4 order); `setAsset` also
  requires a live proxy answer (`latestRoundData().answer > 0`) and a band within [25, 200] bps.
- Why: no Pyth feed exists to map; the band is per feed because Chainlink sets the deviation threshold per feed; the
  live-answer check and the proxy-shape check (`phaseAggregators(phaseId()) == aggregator()`) reject an aggregator
  address; corrected 2026-12-21: the 4663 aggregators answer direct reads, so the shape check does the rejecting
  (spec §2, C16). No interface signature changes.
- Affects: M5a indexer (`AssetSet`), M8 manifest and launch batch.

### 2026-12-22 — IMarketFactory.listDay and IStockTokenAllowList.setAsset: comments only

- Change: NatSpec only, no ABI change. `listDay`: a previous close is the reference only while the token's multiplier
  is the one that day was listed with; after a change the reference is the asset proxy's latest round. `setAsset`: the
  comment names the proxy-shape check (`phaseId()` and `aggregator()` non-zero, `phaseAggregators(phaseId())` equal to
  `aggregator()`), which the contract has made since M8s.
- Why: the reference rule was wrong after a share split. A stored close is a token price, which a split does not move;
  the factory restated it by the change of the multiplier, so after an N:1 split the reference was N times too high
  (Chainlink settlement spec §8, C32; found by the final review of M8s). The `setAsset` comment left out one of the
  checks (C16).
- Affects: M8a replay (a token-day listed after a multiplier change takes its reference from the feed, with that
  round's id in `refRoundId`), M8c launch check (each configured proxy must have the shape).

### 2026-12-22 — IMarketFactory.listDay: comment only, one day back

- Change: NatSpec only, no ABI change. `listDay`: the stored close is the reference only when it is from the trading day
  directly before. In every other case the reference is the asset proxy's latest round. `PreviousDayNotFinal` is about
  that one day too: an older listed day that is not final no longer blocks a listing.
- Why: the factory skipped void and unlisted days and used a close up to 3 trading days old, although the feed had the
  right price. After a missed day with a 5% move, a trader who bought the obvious side of every market took the pool's
  budgets, and a real move beyond a factor of 2 voided the two following days as well (Chainlink settlement spec §8,
  C15; found by the review of the C32 change).
- Affects: M4 keeper (a listing after a day without a usable close needs a fresh round, `ReferenceStale` until then),
  M8a replay (the same token-days take their reference from the feed, with that round's id in `refRoundId`).

### 2026-12-22 — IMarketFactory.listDay and DayInfo.refRoundId: comments only, the reference is always the feed's round

- Change: NatSpec only, no ABI change. Replaces the reference rule of the two entries before this one. `listDay`: the
  reference is always the asset proxy's latest round, with the guards as they were. The close of the trading day directly
  before only bounds it: when that day was listed and is not void, an answer below half or above twice its close reverts
  `BadReferencePrice`. `PreviousDayNotFinal` stays. `refRoundId` is the reference's round in every listing, never 0.
- Why: a listing can be hours late, and the close of the day before is then hours old. After an overnight move of 5% a
  trader who bought the obvious side of every market still took the pool's budgets (Chainlink settlement spec §8, C15).
  No multiplier is compared any more: a token price does not jump in a split (C32).
- Affects: M4 keeper (every listing needs a round at most 87,300 s old), M5a bundles and the verifier (`refRoundId` is
  never 0 on a day listed under this rule; no reader treats 0 in a special way), M5b and M6 texts that say the strikes
  are set around the previous close, M8a replay (the reference of a token-day is the latest round at its listing).

### 2026-12-22 — IMarketFactory.listDay and MarketSkipped: comments only, when a day can be listed

- Change: NatSpec only, no ABI change to any interface. `listDay` refuses from the session's open on (`TooLate`; before,
  from 70 minutes before the close). It refuses while the pool's deposits are frozen, which is while a traded market of an
  earlier day is unswept: `SweepsPending`, an error declared in `MarketFactory` itself. A budget the pool refuses with
  `ReserveCapExceeded` or `QueueFirst` reverts the whole listing with the pool's own error; skip reason 3 is left for
  refusals that do not clear with a sweep or a queue run (`BudgetTooLarge`, a USDG freeze).
- Why: opening prices assume a full day of volatility, so a listing late in the session is worth 1,300 to 2,100 USDG per
  token-day to an informed lister. Whoever listed a day before the sweeps could fix it at one of seven markets, or keep
  deposits and the withdrawal queue closed day after day with one small trade (final review of M8s, N1 to N3; Chainlink
  settlement spec §8, C33 to C35).
- Affects: M4 keeper (cutoff at the open; `SweepsPending`, `ReserveCapExceeded` and `QueueFirst` are wait and try again),
  M7 §2 (the listing order is a gate on chain now), `DeployLocal` and the devnet reset (no day to list during a session),
  M8 seed rule (a seed for one day needs all sweeps before the next listing).

### 2026-12-23 — ILMSRMarket, IMarketFactory, IHousePool: comments only, trading ends at the open and the team funds the pool

- Change: NatSpec only, no ABI change to any interface. `haltTs` is the session's open, 9:30 ET, on every day (before: 10
  minutes before the close). `listDay` refuses from one hour before the open on (`TooLate`; before: from the open on).
  `guardianVoid` is therefore possible only before the open. `LateHourCap` is retired: no trade happens in the last hour
  before the close, and the market no longer keeps `lateBought` (a getter of `LMSRMarket`, never in the interface). Only
  `HousePool.depositor()` may deposit; the view and the error `NotDepositor` are declared in `HousePool` itself. The hard
  cap of `maxBudgetBps` goes from 200 to 500.
- Why: the launch rules (Chainlink settlement spec §8.1, C36 to C39).
- Affects: M4 keeper (listing cutoff), M5a and M5b (halt texts, the state between 9:30 and the result, deposits), M6 (halt
  texts, deposit tools), M7 (who may deposit, the cap), M8 deploy (`HousePool`'s fifth constructor argument, limits), M8a
  replay (the halt).

### 2026-12-23 — IMarketFactory.DayInfo.openTs: comment only

- Change: NatSpec only, no ABI change. The comment said `openTs` is for "display and calendar only". Since C36 it is every
  market's `haltTs`: trading ends then.
- Why: the comment was wrong after the entry before this one (review of the launch version).
- Affects: nobody; readers of the source.

### 2026-12-23 — ILMSRMarket.voidMarket: a corporate action pays the opening prices

- Change: behaviour and NatSpec, no ABI change. `voidMarket(CORP_ACTION)` stores `priorWad` as the void prices instead of
  the averages of the hour before the halt. Fees are refunded as before, `Voided` and `finalInfo()` carry the prices as
  before, and every other reason pays what it paid.
- Why: ex-dates are public, and once the token shows its step nobody can trade. A price pushed just before the step stood
  through the whole window and was paid, by the pool and by other traders (audit of 2026-12-23, M-1; decided by the user
  the same day; Chainlink settlement spec §8.2, C41).
- Affects: M5a (it stores the emitted prices, no change), M5b and M6 texts that say that every void pays the average, M8a
  replay (the simulated payout of corporate-action days), M8 deploy (the code hash of `MarketSettlement`).

### 2026-12-24 — Constants.B_MIN: the smallest market is one share

- Change: behaviour, no ABI change. `PriorMath.liquidity` and `MarketSettlement.validateConfig` take `b` from 1 share on; it
  was 100 shares. `IMarketFactory` is not touched. Its comment on skip reason 2 still says "outside [1e3, 1e6] shares". The
  lower bound there was wrong before this change too (100 since M2, 1 now). The next entry corrects it.
- Why: a launch pool of 100 USDG could not open a market (user decision of 2026-12-24; Chainlink settlement
  spec §8.3, C42).
- Affects: M4 keeper and M6 (smaller amounts, no new rule), M5a and M5b (prices that move far with a small trade), M8a replay
  (`B_MIN` in its settings), M8 deploy (the copied constant in the launch checks, the code hashes of `PriorMath` and
  `MarketSettlement`, the launch amounts).

### 2026-12-24 — ILMSRMarket.voidMarket: a tie pays the opening prices; IMarketFactory: comment only

- Change: behaviour and NatSpec, no ABI change. `voidMarket(TIE_ZONE)` stores `priorWad` as the void prices, as
  `voidMarket(CORP_ACTION)` has done since 2026-12-23, instead of the averages of the hour before the halt. Fees are refunded
  as before, `Voided` and `finalInfo()` carry the prices as before, and every other reason pays what it paid. In
  `IMarketFactory` the comment on skip reason 2 now names the real bounds of `b`, 1 to 1e6 shares.
- Why: a tie is common, and in a small market one trader could hold the last hour's average at 98% for 0.42 USDG and be paid
  that price on a tie (review of the small-pool version, M-1; decided by the user on 2026-12-24; Chainlink
  settlement spec §8.2, C43).
- Affects: M5a (it stores the emitted prices, no change), M5b and M6 texts that say what a tie pays, M8a replay (the simulated
  payout of ties), M8 deploy (the code hash of `MarketSettlement`).

### 2026-12-24 — HousePool: everybody may deposit up to a cap; IHousePool: comments only

- Change: behaviour and NatSpec, no change of `IHousePool`'s ABI. `deposit` and `depositWithAuthorization` take USDG from
  anybody while `HousePool.depositCap()` is not 0, the pool's value for deposits stays within the cap with the deposit in it,
  and somebody already holds shares. `depositor` stays without a limit. `requestWithdraw` refuses a request worth less than
  10 USDG. Declared in `HousePool` itself: `depositCap()`, `setDepositCap(uint256)` (timelock), `closeDeposits()` (the
  factory's guardian), the event `DepositCapSet`, the errors `DepositCapReached`, `RequestTooSmall` and `NotGuardian`, the
  constant `MIN_REQUEST`.
- Why: the user opens the pool to everybody from the launch on (decision of 2026-12-24; Chainlink settlement
  spec §8.4, C44). The minimum of a request
  keeps dust in the queue from blocking the listings.
- Affects: M4 keeper (requests of others in the queue), M5a (deposits and requests of others, the cap and its event), M5b and
  M6 (deposit, its limits and its warning), M8 deploy (the cap in the manifest, the code hashes of `HousePool` and
  `DeployMainnet`), M8a replay (nothing in the rules).

### 2026-12-25 — Base: StockViews and StockView are new; no interface changes

- Change: two new contracts in `contracts/src/base/`. A `StockView` answers the four reads of `IStockToken` for
  one B20 stock token on Base: `uiMultiplier`, `newUIMultiplier` and `effectiveAt` from the token, `oraclePaused` from
  Coinbase's oracle registry. `StockViews` makes the views and stands where `StockTokenAllowList` expects its beacon. A view
  answers only when `StockViews.viewOf` names it, else it reverts `NotFromHub` (review of 2026-12-25). No
  existing contract, interface or signature changes, and the code hashes of the eleven contracts that a deploy creates stay.
- Why: Closari moves to Base (user decision of 2026-12-25). The stock tokens there have no `oraclePaused()` and no beacon
  proxy, so the existing reads would revert (Chainlink settlement spec §8.5, C45).
- Affects: M4 keeper, M5a, M5b and M6 (the token of a market is the view; `token()` of a view names the stock token), M8a
  replay (feeds of Base), M8 deploy (one more contract before the allow-list, the views after the deploy, chain 8453, USDC
  in the place of USDG).
