# Closari M8: security pass, settlement replay and mainnet-launch preparation, design

Date: 2026-12-21. Status: written on branch `m8` (cut from `main` at d0ba88f); approval pending. Builds on every
earlier design: M1 (`2026-11-21-closari-monorepo-m1-design.md`), M2, M3, M4, M7, M5a, and the M5b and M6 designs on
their branches (`2026-12-20-closari-m5b-site-design.md`, `2026-12-20-closari-m6-mcp-design.md`). The M1 spec's
"Cross-milestone obligations" and "Interface change log" stay binding. Sources: Backend §7 (threat model), §8
(roles), §9 (test plan and the replay), §10 (CI), §11 (M8 row), §12 (kill criteria), §13 (open questions);
Overview §10 (access) and §14 (copy rules); `security/triage.md`; the carry-forward sections of every earlier spec;
the M5a execution ledger and final review triage.

The user asked for the whole project to be built without check-in questions. Every design call below is a
controller default, recorded in §3.

## 1. Goal and scope

M8 takes Closari from "built and reviewed milestone by milestone" to "ready for a mainnet go decision". It does not
deploy anything to chain 4663. Broadcasting to mainnet is irreversible and stays with the user.

In scope:

1. **Contract security pass.** A second static analyser, release-strength fuzz and invariant runs, per-file
   coverage gates, a self-audit checklist per contract, the outcome-label audit across every surface, the Chainlink
   feed checks (D10 as amended by the Chainlink settlement design) and a fresh pin of the 4663 stock-token list.
2. **The 30-day settlement replay** (Backend §9, the M8 acceptance item). The tooling, the dataset format, the
   Solidity and TypeScript replays, the trading simulation and the report, all built and tested. The real run needs
   a team item (an archive RPC); without it the steps that need it skip with a message that names what is
   missing.
3. **External review package.** An audit-ready folder with a commit pin, scope, threat model, known issues,
   invariants, test instructions and the deployment diff. The review itself is a team item.
4. **Mainnet deploy preparation.** `DeployMainnet` driven by a launch manifest, address prediction, a no-broadcast
   dry run on a 4663 fork, source verification, post-deploy and post-configuration checks, the timelock batch for
   the launch configuration, and the launch, canary, pause and rollback runbooks.
5. **Production ops hardening.** The backend library upgrades, chain configuration for 4663, row-level security,
   snapshot-consistent reads, measured indexes, one alert catalogue and its routing, trusted-proxy narrowing, the
   keeper's pre-4663 list, backups, and the production host model.
6. **Launch gating.** A machine-checked launch checklist that refuses to pass while any team item is missing, and
   the Backend §12 kill criteria served from one table by `/v1/stats`.
7. **The carried minors** from the M5a, M5b and M6 reviews, each with a decision (§11).

Not in scope: anything only the team can do (§14), any broadcast to chain 4663, publishing anything, and installing
anything on a server without the user's go-ahead (AGENTS.md).

**Interface changes:** the Chainlink settlement change (`2026-12-21-closari-chainlink-settlement-design.md`, §10),
logged in the M1 spec's change log by M8s. Any other interface change a review finding needs follows the M1
change-log rule unchanged.

## 2. Starting point

- `main` holds M1 to M4, M7, M5a and (since 2eb5530) M6. M5b merges within hours. This spec assumes both are on
  `main` before the first M8 plan task, and the plan's task 1 merges `main` into `m8`.
- **No mainnet deploy script exists.** `contracts/script/` holds only `DeployLocal.s.sol`, which refuses anything
  that is not an anvil node and deploys mocks for Pyth, Chainlink, the beacon and (on 31337) USDG. Its address
  prediction (nonce-based, factory last), its `_checkWiring` and its timelock helper are the starting point for
  `DeployMainnet`.
- CI (`ci.yml`): lint, typecheck, unit tests, `bun run checks`, schema drift, ABI check, gitleaks; contracts (fmt,
  sizes, tests, ffi, gas snapshot, coverage ≥ 95% lines and branches overall); fork tests at `latest` on the public
  RPC; keeper e2e; services tests and e2e; Slither 0.11.6 with `--fail-medium`; site build and checks. `nightly.yml`
  runs the 50k-run invariant profile, the chain probe and `scan --check`.
- `security/triage.md` lists ten Slither false positives (T1 to T10), the retired Aderyn, the accepted coverage
  artefacts, accepted risk (d) (the listing reference), the M3 release gates, the M7 fee-capture fix and the gas
  records for M1 to M7.
- Open release gates: none from Pyth. The real-Pyth fixture tests, the M5a level 3 accumulator check, the Pyth
  feed ids and the M4 fork-and-warp day with Hermes updates are void since the Chainlink settlement change (M8s);
  the Chainlink gates of §12 replace them.
- The token pin (`contracts/deployments/4663-assets.json`) counts 213 genuine tokens; the nightly scan now sees 224.

## 3. Decisions taken

Every row is a controller default. Where a row reconciles or overrides a source, the third column says which.

| # | Topic | Decision | Reconciles |
|---|---|---|---|
| D1 | Split | Three sub-milestones: M8a security pass and replay, M8b services hardening, M8c deploy, review package and launch gating (§4) | One M8 row in Backend §11 |
| D2 | Order | M8a first. M8b may run in parallel (services only, no contract files) and merges second. M8c last, because it pins the review commit | none |
| D3 | Second analyser | Wake (Ackee Blockchain), pinned exactly, gating high and medium detections through `security/triage.md`. Fallback: Semgrep with a pinned smart-contract rule set, if Wake has no release in the 6 months before the plan task | Backend §10 "Slither and Aderyn"; M1 §7.1 "M8 must choose a second static analyser" |
| D4 | Triage gate | `scripts/checks/check-static.ts` replaces `check-aderyn.ts`: it reads the Slither and Wake JSON reports and fails on any high or medium finding whose detector and location are not in `triage.md` | M1 kept `check-aderyn.ts` for a supplied report |
| D5 | Release strength | A `release` Foundry profile: fuzz 100,000 runs, every invariant suite at 50,000 × depth 200 (overriding the suites' inline settings), ffi differential fuzz 10,000. Run by a manual workflow, one matrix job per suite, on the review commit and again on the deploy commit; seeds, durations and results recorded in `security/release-runs.md` | Backend §9 (50,000 nightly); M7 suites run 1,000 or 2,000 nightly |
| D6 | Coverage | Keep ≥ 95% lines and branches overall; add a per-file floor of 90% lines and 90% branches for every file in `contracts/src` (vendor excluded). Exceptions only with a triage entry | Backend §10 item 5 |
| D7 | Self-audit | One checklist per contract (9) and one for the libraries, from the fixed template in §5.4, in `security/self-audit/` | none |
| D8 | Outcome labels | One mapping, `outcomeLabel(kind, index, edges?)`, in `@closari/core`, for ABOVE and RANGE only. The site, the API copy and the MCP tools import it; a shared vector file (no UP/DOWN case) is asserted in each surface's tests | M5b found a reversed label; each surface had its own map; amended by the Chainlink settlement design |
| D9 | Token pin | Re-run the beacon scan where 4663 is reachable and commit the new pin (224 or whatever the scan then finds). `scan --check` keeps warning on new tokens and failing on a changed launch token | M1 pin of 213 |
| D10 | Chainlink feed check | For each asset, the proxy's `decimals() == 8`, `description()` names the ticker, `accessController() == 0`, the proxy shape (`phaseAggregators(phaseId()) == aggregator()`, both non-zero), the aggregator's latest round and answer equal to the proxy's (phase prefix removed; open direct reads are reported, not a failure), the proxy is not its aggregator's SVR proxy (its address is not in the aggregator's runtime code, read at the same block; Chainlink settlement design C31), the latest answer passes the listing scale guard and fits `int64`, and lies within a factor of 2 of the replay dataset's last close; failing it blocks launch (`bun run --cwd packages/core feed-check`) | M3 "confirm before M8"; Pyth feed ids retired by the Chainlink settlement design |
| D11 | Real Pyth fixtures | Retired. Fork tests read the real proxies; a small committed round dump (public data) backs the offline core tests | Chainlink settlement design §13.2 |
| D12 | Buy gas | 262k against the 180k target is accepted. The four cold calls of the corporate-action stop are the T13 defence; the cost at 4663 gas prices is small. Recorded in `triage.md` | M2 and M3 "M8 decides" |
| D13 | Replay definition | Four layers on one dataset (§6.4): the TypeScript reference, a logic replay in Solidity with `MockProxy` fed the dataset's rounds, a fork replay against the real proxies and tokens on a 4663 archive fork, and a field-by-field comparison; plus a trading simulation (§6.5) | Backend §9 "fork with real bytes, and/or the TS reference"; amended by the Chainlink settlement design |
| D14 | Replay sources | Chainlink rounds through the proxy with any 4663 RPC; an archive RPC for token state and the fork replay; no Hermes | Backend §9 data line; amended by the Chainlink settlement design |
| D15 | Missing data | Every collector and replay test skips with a message naming the missing item. The report marks those metrics "not measured", and the launch check refuses a report with any unmeasured gate metric | none |
| D16 | Replay window | The 30 trading days ending 7 days before the launch date. A rehearsal runs on the latest 30 days as soon as data allows | Backend §9 |
| D17 | Halt time | Settled by M9 H1: trading ends when the session opens (`haltTs = openTs`). The report gives the "decided at the open" rates (§6.6) for the ±1.5% ABOVE strikes and for RANGE markets as information, without a recommendation | Backend §13 item 13; M9 H1 |
| D18 | Replay home | A new Bun workspace, `@closari/replay` (`apps/replay`); data in `replay/datasets/<id>/`, reports in `replay/reports/` | none |
| D19 | Address method | A fresh deployer EOA at nonce 0 and plain `CREATE` at fixed nonces, libraries included. Every address is predicted from the deployer address before broadcast and committed | Backend §10 asks for CREATE2 salts; M1 §4.2 shows the calendar-factory cycle cannot use CREATE2 |
| D20 | Roles at deploy | The timelock is initialised in the deploy itself: no delay yet (the setup batch of D21 ends by setting it), no admin, proposer the owner multisig, executor open to anyone, cancellers the owner and guardian multisigs. Guardian, treasury and token recipient are constructor values. The deployer never holds a role, so there is nothing to renounce; the post-deploy check still proves it | Backend §8 "deploy, wire, renounce"; M1 obligation 7 |
| D21 | Launch configuration | Calendar, assets (each with its `tieBandBps`), the template (no UP/DOWN), fees, bounties (close and batch), staking tiers, pool limits and listing bounty go through the timelock as one generated multisig batch, proposed and executed right after the deploy, before any outside money is in the contracts. Its last call sets the timelock's delay to 1 hour for the launch period. One later call sets the final 48 hours, once the launch is stable and at most 21 days after the setup | User decision, 2026-12-22: the launch must not take a week (was: 48 h from the start); amended by the Chainlink settlement design |
| D22 | Parameters | All deploy and launch values come from a launch manifest kept outside the repository; the repository holds its schema and a placeholder example (§8.1). Code constants (fee split, halt, caps, windows) are asserted against the manifest's sign-off, never set | none |
| D23 | Fresh multisigs | The deploy refuses unless each multisig has code, nonce 0, the manifest's owners and threshold (proposal 3-of-5 owner, 2-of-4 guardian) and no owner shared with the other | Backend §8 "fails if either multisig has been used" |
| D24 | Pool opening | Since 2026-12-24 the pool takes deposits from everybody up to `pool.depositCap`, 10,000 USDG at the launch (settlement design C44). It is deployed closed; the owner opens it after the treasury's first deposits. Before that: the team funds the pool (M9 H3, H4). One address may deposit, a constructor value of `HousePool`: the treasury multisig, unless the manifest names another. The guardian keeps listing paused until the pool holds the manifest's opening amount | User decision, 2026-12-23 (was: open deposits, 2026-12-22; before that a seed multisig) |
| D25 | Dry runs | CI: a 4663 fork at `latest` on the public RPC, the example manifest, stub multisigs, no broadcast to 4663, then the post-deploy and post-config checks. Before the real broadcast: the same run with the real manifest on a host that reaches 4663 | none |
| D26 | Canary day | The Backend §11 one-day dry run is the public launch day itself, with small budgets: 3 USDG per market since 2026-12-24 (§8.1), before that 140 USDG in the small launch profile (was 50 USDG, which is under the factory's least liquidity and opens no market; each stock has its own least budget, §8.1). There is no separate day before the launch. Budgets rise through the timelock the same evening, one hour after the proposal, and only after every token-day settles from a round with no void other than `TIE_ZONE` or `CORP_ACTION`, and no alert above warn | Backend §11 M8 acceptance; amended by the Chainlink settlement design |
| D27 | Production host | Amended 2026-12-21 by the user: production runs on the shared host and replaces the devnet there once it is validated; there is no dedicated host. The two never run together, and each keeps its data (`infra/shared-host/production`). The services run under a non-sudo service user with systemd hardening. Signed container images are deferred after launch; a deploy is a pinned commit with a frozen lockfile | Backend §10 containers |
| D28 | Deploy user (M1 (e)) | The site deploy key gets an `rrsync` forced command limited to the web root; the `deploy` user leaves the `docker` group; required reviewers on the `production` environment (a GitHub UI step for the team) | M1 open decision (e), carried by M4 |
| D29 | Backend upgrade | Hono 5 and postgres.js 4. The stream gets its own single-connection LISTEN client, so it no longer reaches into postgres.js internals on any version. If postgres.js 4 blocks this, stay on 3.4.x and record why | M5a P8 |
| D30 | Confirmations | On 4663 the indexer refuses `CONFIRMATIONS=0` unless `RPC_PINNED_BACKEND=true` (the operator states the RPC is one node). The 4663 default comes from measurement (§7.2) | M5a D11 and the Task 4 risk |
| D31 | Reorg window | `REORG_WINDOW` on 4663 covers at least 10 minutes of measured block time and at least twice the deepest reorg seen | M5a §6.4 |
| D32 | RPCs on 4663 | Keeper, indexer and API refuse to start on 4663 without a second RPC. The indexer's primary must serve historical state (archive) | Backend §4 "two RPCs"; M5a D13 optional |
| D33 | Row-level security | `alerts` gains a `source` column; `closari_api` may write only rows with source `api`. `service_state` keys gain an owner prefix; the API writes only `api.*` keys. Both enforced by RLS policies | M5a P11 gave the API write access to both tables |
| D34 | Snapshot reads | API procedures that run more than one query use one `REPEATABLE READ READ ONLY` transaction and report the indexer cursor of that snapshot | none |
| D35 | Indexes | Added from `EXPLAIN ANALYZE` of the hot queries on a seeded 90-day load database, as a new numbered migration, with a test that the indexes exist | none |
| D36 | Alert catalogue | One `ALERT_CODES` table in `@closari/service` (code, severity, source, meaning); keeper, indexer and API import it; a check fails on an alert code written as a literal | M5a ledger |
| D37 | Alert routing | Separate webhooks for critical and warn alerts; a heartbeat alert when the monitor has not run for 5 minutes; an external uptime check of `/v1/status` freshness (provider is a team item) | Backend §4.1 |
| D38 | Trusted proxy | On 4663 the API and MCP refuse to start without an explicit `TRUSTED_PROXY_CIDRS`; the loopback default stays for local chains only | M5a D42 |
| D39 | Rate-limit scale-out | Launch with one API instance and in-process buckets. The scale-out design (a shared store) is documented, not built; triggers are named | M5a D5, D43; M6 D20 |
| D40 | Backups | Nightly encrypted logical dump of the API-owned tables, weekly full dump, 14-day retention, off-host target (team item); a restore drill runs in CI. Chain tables are rebuildable from `START_BLOCK` | none |
| D41 | Keeper pre-4663 list | Every item of M4 §10's pre-4663 list is done in M8b, with the switch to the shared adaptive pager. The Hermes items are void (Chainlink settlement design) | M4 §10; M5a §15 |
| D42 | Launch check | `bun run launch:check` reads the manifest (path from env) and refuses, listing every missing or placeholder item. `--offline` checks completeness; `--live` also checks chain, network and service facts | none |
| D43 | Kill criteria | One `KILL_CRITERIA` table in `@closari/core` (Backend §12 thresholds and dates); `/v1/stats` and the site's stats page read it. The live launch check asserts that `LAUNCH_DATE` equals the manifest's go date | M5a §8.10 had the numbers inline |
| D44 | Review scope | Primary: `contracts/src` and `DeployMainnet`. Secondary, at the reviewer's choice: the TypeScript verifier and settlement reference, the keeper and the relayer | Backend §11 "external review" |
| D45 | Review package | `security/review/` with a generated `manifest.json` (file hashes, commit, toolchain versions). The commit pin is a local tag; pushing it needs the user | none |
| D46 | Calendar and skips | A CLI in `apps/calendar` (`@closari/calendar`, today a placeholder) builds the quarterly timelock calendar batch with a diff against chain state, and a guardian `setSkip` batch from a team-supplied ex-date file. The always-on calendar service stays after launch | Backend §4.3 |
| D47 | WalletConnect | Added as a lazily loaded wallet source, used only when a project id is configured; its CSP origins are added only in that case | M5b B16 |
| D48 | Dependency audit | `bun audit` at high severity in CI; findings fixed or triaged in `triage.md` | none |
| D49 | Copy word list | One Overview §14 list in `scripts/checks/`, shared by the API, site and MCP copy checks | M5b §13 item 3; M6 §11 |
| D50 | Licence | Decided by the user on 2026-12-23: BUSL-1.1 for the contracts' code, licensor Closari. Controller defaults, which the legal check can still change: use grant for work with the deployed contracts, change date 2030-12-27, change licence MIT. The third-party files keep MIT; services, site and tools are not decided. Only the header lines changed: `contracts/deployments/frozen-sources.json` has the reviewed tree, the new one and one hash of the sources without their first line, and a test compares them | Backend §13 item 12 |
| D51 | Chainlink cross-check | Retired: Chainlink is the settlement source (Chainlink settlement design C1). Whether to contact the feed operator is a team choice and does not block launch | Backend §13 item 7 |
| D52 | Fork block | CI pins `FORK_BLOCK` once an archive RPC secret exists; until then fork tests run at `latest` | M1 §7.1 |
| D53 | Nightly replay | The nightly job replays the newest trading day with the public RPC; it adds token state when the archive RPC secret exists | Backend §10 item 10; amended by the Chainlink settlement design |
| D54 | Listing after a void streak | Retired: the listing reference is always the proxy's latest round, behind its guards, so no listing waits for the session (Chainlink settlement design §8) | M4 §10 Hermes-mode item |

## 4. Sub-milestones and order

| Sub-milestone | Scope | Depends on | Output |
|---|---|---|---|
| **M8a** security pass and replay | §5, §6, the contract minors of §11 | M5b and M6 merged | Candidate review commit (contracts), replay tooling, rehearsal report where data allows |
| **M8b** services hardening | §7, the service minors of §11 | M8a task 1 (merge baseline) | Services ready for 4663 configuration |
| **M8c** deploy, review package and launch gating | §8, §9, §10 | M8a; M8b merged | `DeployMainnet`, checks, runbooks, launch check, review package and tag |

M8a comes first because the security pass and the replay are what can still change contract code: a finding, an
edge, a budget or the halt constant. M8b touches no contract file and can be built beside M8a. M8c comes last
because the review commit must contain the final contracts and the deploy script that the reviewer audits.

After M8c the team runs the external review. Its fixes, the final replay on the launch window and the go decision
are a later step (call it M8d), planned once the review report exists.

## 5. Contract security pass (M8a)

### 5.1 Static analysis

- Wake runs in a new CI step of `static-analysis`, next to Slither, at a pinned version, with its JSON output kept
  as a build artefact. The plan task confirms the pinned release is recent (D3) before wiring it in.
- `check-static.ts` (D4) reads both reports. A triaged finding needs a `triage.md` row naming the tool, detector and
  location. Nothing is silenced inline (M8a review): the gate refuses any `slither-disable` or `wake-disable` comment
  in `contracts/src`, since Slither drops a finding when any one of its elements sits under one, and it fails on a
  row that no longer matches a finding. The Aderyn row in `triage.md`
  becomes a short historical note.
- Every new detector hit at medium or above on the M8a candidate commit is fixed or triaged with a reason, in the
  T-numbered format already used.

### 5.2 Release-strength runs

- `foundry.toml` gains `[profile.release]` (D5). Suites that set run counts inline read an environment switch so
  the release profile can raise them to 50,000 × 200 without editing each suite.
- `release.yml` (`workflow_dispatch` only): one matrix job per invariant suite and one for the fuzz tests, each
  within the 6-hour job limit, with the seed printed and kept. The ffi differential fuzz runs at 10,000.
- `security/release-runs.md` records, per run: commit, suite, runs × depth, seed, wall time, result. A failure stops
  the release; a shrunk counterexample becomes a unit test before the fix.

### 5.3 Coverage

- `check-coverage.ts` adds the per-file floor (D6) and prints a per-file table. The existing overall gate and the
  fixed coverage seed stay.
- The `--ir-minimum` source-mapping artefacts already listed in `triage.md` are re-measured on the candidate commit
  and the entry updated with the new figures.

### 5.4 Self-audit checklists

One file per contract in `security/self-audit/`: `ExchangeCalendar`, `StockTokenAllowList`, `MarketFactory`,
`LMSRMarket`, `SettlementOracle`, `HousePool`, `FeeRouter`, `ClsrToken`, `ClsrStaking`, plus `libraries.md` for
`Constants`, `LMSRMath`, `MarketSettlement`, `PriorMath`, `StrikeMath` and `TryTransfer`. Each file
answers the same headings, with file and line references:

1. **External surface.** Every external or public function: who may call it, its guard, state written, external
   calls made, events emitted, and the test that covers each revert path.
2. **Invariants owned.** Which of I1 to I17 this contract upholds or relies on, and where each is asserted.
3. **Value flows.** Every transfer of USDG, ETH or $CLSR: from, to, amount source, and what happens when USDG refuses
   (freeze, pause, removed facet).
4. **Reentrancy and ordering.** Guards, checks-effects-interactions, and every external call to a contract that is
   not immutable or trusted.
5. **Arithmetic.** Rounding direction of every division (house favour), `unchecked` blocks with their bound,
   casts, overflow bounds of the LMSR and prior maths.
6. **Assembly.** Every block, what it does, and why it cannot corrupt memory or storage.
7. **Time.** Every `block.timestamp` comparison, against which snapshot, and the sequencer trust it implies (T12).
8. **Bounded work.** Every loop and its bound; anything a third party can make unbounded.
9. **Roles and immutables.** Every immutable and who set it at deploy; every timelock or guardian setter with its
   code cap.
10. **External trust.** The Chainlink proxies, USDG, Permit2, the stock-token beacon and staking: what is trusted and what
    is checked.
11. **Deploy values.** Which constructor or timelock values the manifest supplies, and the check that proves them.
12. **Known issues.** Residual risks that touch this contract, linked to the review package's known-issues list.

The checklists are written against the candidate commit and re-checked against the review commit.

### 5.5 Chainlink feed checks and the token pin

Amended by the Chainlink settlement design (§13.3): the Pyth fixtures, feed ids and the Hermes fork day are void.

- **Feed checks (D10).** `bun run --cwd packages/core feed-check` reads `config/assets.8453.json` and checks, for
  each asset's proxy: `decimals() == 8`, `description()` names the ticker, `accessController() == 0`, the proxy
  shape (`phaseId()` and `aggregator()` non-zero, `phaseAggregators(phaseId()) == aggregator()`), the aggregator
  agreeing with its proxy (the same latest round, phase prefix removed, and answer), and a latest answer that is
  positive, fits `int64` and passes the listing scale guard at the stock's own step. Base's aggregators answer an account and
  refuse other contracts: reported, not a failure, since Closari reads only through the proxy. It also reads the aggregator's runtime
  code at the same block: an aggregator hides new rounds from its SVR proxy until a cutoff has passed and holds that
  proxy's address as an immutable, so a configured proxy whose own address is in the code fails the check, and any
  other is noted as a standard proxy (Chainlink settlement design §4.1, C31). With `--closes <file>` (the replay
  dataset's last closes) it also checks that the latest answer lies within a factor of 2 of that close; without the
  file that item is reported as not measured. It runs in CI's fork job. Failing it blocks launch.
- **Token pin (D9), until 2026-12-26.** On Base there is no factory log to pin: `bun run scripts/checks/coinbase-list.ts` compares
  the known tokens with Coinbase's public list every night, `probe` asks Base's B20 factory about each, and the pin file and
  the scan are gone. As it was on Robinhood Chain: `scan` runs on a host that reaches 4663 (the shared host, or a `workflow_dispatch` job that
  uploads the file as an artefact). The new `4663-assets.json` is committed from the maintainer's machine. The
  launch symbols, the beacon, its implementation and the proxy codehash must be unchanged; any change stops M8 and
  is reported, since the allow-list takes the codehash as an immutable (T7).
- **The fork-and-warp day** for all 12 tokens is the fork replay of §6.4 run on one day; it needs an archive RPC.

### 5.6 Outcome-label audit

- `@closari/core` gains `outcomeLabel(kind, index, edges?)`: ABOVE 1 is Yes (settlement price strictly above the
  strike) and 0 is No; RANGE index i is bucket i in edge order, with the bucket text built from the edges. UP/DOWN
  markets no longer exist (Chainlink settlement design C11), so the vector file has no UP/DOWN case. It follows
  `SettlementOracle._settle` and core's `marketOutcome`.
- A vector file (`packages/core/test/vectors/outcomes.json`) lists kind, index, edges and the expected label. The
  core, site, API copy and MCP test suites each assert it, so a surface that keeps its own map fails.
- The site's live views, the paper terminal's illustrative markets, the settlement page, the portfolio, the API's
  copy and every MCP tool's `display` text switch to the core function.
- The review package carries an audit table: every place an outcome index becomes text, by file, with the test that
  covers it.

### 5.7 Other contract carry-overs

- `triage.md` records D12 (buy gas) and the final sizes; `LMSRMarket` keeps the headroom recorded there under its
  23,500 B gate, which limits what a review fix can add to the market (§15).
- The M4 batch-bounty edge is gone: `voidNoOpen` no longer exists (Chainlink settlement design §5).
- Interfaces stay frozen apart from the logged Chainlink settlement change. `abi:check` must pass on every M8
  commit.

## 6. The 30-day settlement replay (M8a)

### 6.1 What it is

Rewritten by the Chainlink settlement design (§13.1). The replay answers two questions before launch, on real data
from chain 4663:

1. **Does the code settle the way the published rule says?** The TypeScript reference and the Solidity contracts
   agree on every close round, guard, day void and market outcome. Zero mismatches is a hard gate.
2. **Are the parameters right?** Void rates per kind under the band, guard voids, how often the 9:30 price already
   decides, and pool P&L under simulated trading.

### 6.2 Data and where it comes from

All free:

| Item | Per | Source | Needs |
|---|---|---|---|
| Sessions | day | `@closari/core` calendar | nothing |
| Every Chainlink round in the window and 3 days before it: id, answer, `startedAt`, `updatedAt` | feed | `getRoundData` through the proxy, batched with Multicall3 (proxy reads are open) | any 4663 RPC |
| Phase ids and boundaries | feed | proxy round ids | any 4663 RPC |
| Token `uiMultiplier`, `newUIMultiplier`, `effectiveAt`, `oraclePaused` at listing and at the settling block (the earliest block after `C + SETTLE_DELAY`) | token-day | `eth_call` at a historical block | archive RPC |
| Block for each timestamp | day | binary search on headers | any 4663 RPC |
| Price path for the trading simulation | token-day | the round series itself (a step path; between rounds the price is within one step) | nothing extra |
| Share closes, for the residual metric only | token-day | a team-supplied file | optional |

Hosts: this PC cannot resolve 4663 RPC names, so collectors run on the shared host or in CI; GitHub runners reach
the public RPC, as the fork job already shows. The collectors use the scan's small batches, pauses and backoff
(d0ba88f), because the public RPC rate-limits.

### 6.3 Dataset

- `replay/datasets/<window-end>/`: `manifest.json` (window, tickers, sources, collector version, RPC kind, sha256 of
  every file), `sessions.json`, `chainlink/<ticker>.jsonl`, `tokens/<ticker>.jsonl`, `blocks.json`. No `pyth/` and
  no `paths/` directories.
- Everything in a dataset is public data and is committed, so anyone can re-run the replay.
- The synthetic generator plants: a close round written seconds before the bell, one written seconds after it, a
  stale feed, a mis-scaled opening round of a new phase, a phase change after the bell (previous-phase close), a
  phase change before it, a tie at each edge of both kinds and at the band's inclusive boundary, a
  corporate-action day, a day with no round before the bell. CI uses it to test every layer without network access.

### 6.4 Layers

1. **TypeScript reference** (`apps/replay` on `@closari/core`): per token-day in order, the close round by rule,
   the guards, strikes from the listing reference (the feed's latest round at the day's listing, settlement design C15)
   through core's strike reference, each market's outcome or void.
2. **Logic replay** (`contracts/test/ReplayLogic.t.sol`, no RPC): the real system with `MockProxy` fed the
   dataset's rounds and phases; lists each day, warps past the bell and the settle delay (`SETTLE_DELAY`, 300 s),
   settles with the hint the keeper's `findCloseRound` would give, writes every result to `replay/out/`.
3. **Fork replay** (`contracts/test/fork/ReplayFork.t.sol`, archive RPC): deploys the system once on a 4663 fork,
   marks it persistent, and for each day rolls the fork to a block before the session to list against the real
   proxy and real token, then to the earliest block after the settle delay to settle against the real proxy. It
   reproduces the chain state the oracle would have seen, token state included, with no mocked calls. Skips without
   `RPC_4663_ARCHIVE`.
4. **Comparison** (`bun run replay compare`): layers 1 to 3 field by field (round id, price, guards, day void,
   per-market outcome, void price inputs). Any difference fails.

One limit is stated in the report: a round older than the previous phase cannot settle a day, by design (C3), as on
launch day.

### 6.5 Trading simulation

- For each token-day, `apps/replay` simulates the day's 7 markets (the round series is the price path, §6.2) with
  core's LMSR and prior references at each fee setting and budget in the manifest grid (proposal: base 25, 50 and
  100 bps; ramp 250 bps; budgets 500, 1,000 and 2,000 USDG).
- Trader types (Backend §9): noise traders, delayed-informed traders who see the path with a lag, late-flow traders
  in the ramp, and a manipulator who pushes the price before a foreseeable void (T13), measured against M3's
  `test_void_lastMinutePush_unprofitable`.
- Output per market: pool P&L against budget, fees by destination (80/10/5/5), bounty and gas cost per day (gas from
  the keeper's report). The bound "loss ≤ budget" holds by construction (I5); the simulation reports the
  distribution, and a breach fails the run as a bug.

### 6.6 Report and thresholds

`bun run replay report` writes `replay/reports/<window-end>.md` and `.json`:

| Metric | Gate |
|---|---|
| Token-days closed from a round (not `NO_PRICE`, `STALE` or `BAD_PRICE`) | ≥ 99% (the window measured 100%) |
| Day-void rate excluding corporate actions and tie zones, by reason | ≤ 3% |
| Tie-zone voids, ABOVE, share of markets | ≤ 8% for the production template (six strikes; measured 7.3%), ≤ 10% for the launch template (±1.5% only; measured 9.6%) |
| Tie-zone voids, RANGE, share of markets | ≤ 30% (measured 25%) |
| Solidity and TypeScript mismatches | 0 |
| Budget gate: simulated markets that could cost the pool more than their budget | none |
| Close round age at the bell, step sizes against the band, phase changes | reported |
| Residual against share × multiplier, when a share file is supplied | reported |
| Decided at the open, when trading ends (ABOVE ±1.5% and RANGE) | reported, for information (M9 H1) |
| Bounty and gas cost per day | reported |

**Two ABOVE limits** (controller default, 2026-12-22). The launch template keeps only the two strikes nearest to the
reference, and those tie most: the far strikes that bring the average down are not listed. A tie void refunds the
fees, and the launch sample is small (17 of 178 markets). The rate is watched after the launch: the void rate of the
days since then is compared with the 10%, and a rate above it is a reason to change the template or the band.

"Decided at the open": for a market, the last round at or before 9:30 ET, when trading ends, lies outside every tie zone
of the market and gives the same outcome as the settlement price. The report gives the rate for the ±1.5% ABOVE strikes
and for RANGE markets, counted on the markets that have a winner, because no earlier round can give the result of a market
that ends in the tie zone; the rate over all markets stands beside it. It is information, not a gate. The report states each
metric's sample size and which token-days lacked data.

**The pool.** The team starts it, and others may deposit up to a cap (settlement design C44). The report shows the budget gate and says that the
pool's simulated result is not part of it.

### 6.7 When data is missing

- Without an archive RPC: token state is `unknown`, those token-days leave the corporate-action metrics and are
  listed, and the fork replay skips. Rounds are always collectable through the proxy with any RPC.
- The report marks every metric without data "not measured". `launch:check` refuses a report with an unmeasured
  gate metric, a window that does not end 7 days before the manifest's launch date, or a dataset hash that does not
  match.

### 6.8 Replay tests

- Unit: the close round by rule on recorded rounds (current phase, previous phase, none before the bell); each guard
  and void reason; strikes chained across days; the share decided at the open; report rendering; the skip messages.
- Synthetic end to end in CI: generate, run layers 1 and 2, compare with zero mismatches, and a deliberately
  altered reference output that the comparison must catch.
- The fork replay of one real day runs with `bun run replay fork <id>`, which sets `RPC_8453_ARCHIVE`; in the fork job it skips. The
  other skips there are named one by one in `scripts/checks/run-fork.ts`, and any other is a failure.

## 7. Services hardening (M8b)

### 7.1 Backend upgrades

- Hono 4.13.27 to 5.x and postgres.js 3.4.11 to 4.x (D29), with `@hono/trpc-server` and drizzle checked for
  compatibility at the same time. Exact pins and `DEPENDENCIES.lock` as before.
- The stream hub's `ListenRegistry` cast into postgres.js internals is removed: the hub opens its own one-connection
  client for `LISTEN`, owns its reconnect and generation logic, and ends that client on the watchdog. The existing
  stream tests, plus a failed re-LISTEN while the database is down, must pass unchanged in behaviour.
- The services suites, the e2e runs and the MCP integration test are the acceptance for the upgrade.

### 7.2 Chain configuration for 4663

- `measure-4663` (in `apps/replay`, run on a host that reaches 4663 for at least 24 hours): block interval
  distribution, every height whose hash changed (reorg depth), head disagreement between two RPCs, how long a log
  takes to appear on both, and the sequencer's timestamp drift against the host clock (Backend §13 item 8, observed
  rather than bounded). The output sets `CONFIRMATIONS` and `REORG_WINDOW` for 4663 (D30, D31) and is committed as a
  measurement note.
- Config validation in keeper, indexer and API: on chain 4663, a second RPC is required (D32), `START_BLOCK` is
  required (already true for the indexer, new for the keeper), `CONFIRMATIONS=0` needs `RPC_PINNED_BACKEND=true`, and
  `TRUSTED_PROXY_CIDRS` must be set explicitly (D38).
- **Archive RPC needs**, listed in the runbook: the indexer's historical reads (pool snapshots, and reads at the
  cursor during a backfill older than the public RPC's state window); the replay's token state (§6.2); pinned
  `FORK_BLOCK` runs (D52). Not needed: Chainlink round walks, the fork replay at `latest`, the deploy dry run.

### 7.3 Database

- **RLS (D33).** Migration `0002`: `alerts.source` (`indexer`, `keeper`, `api`), `service_state` key prefixes
  (`indexer.`, `api.`), RLS enabled on both tables with policies that let `closari_api` read all rows and write only
  its own. The indexer, as owner, is not limited by RLS; the residual "the owner can re-grant itself" is accepted
  (M5a final fix report) and listed as a known issue.
- **Snapshot reads (D34).** A `readSnapshot(fn)` helper in `@closari/db`; status, markets, positions, account, pool
  and settlement procedures use it and add `meta.cursorBlock`.
- **Indexes (D35).** A seeding script builds 90 days × 96 markets × a trade mix in a test database; the plan task
  captures `EXPLAIN ANALYZE` for every API query and indexer hot path, adds indexes where a sequential scan reads more
  than 10,000 rows, and records before and after timings in the migration's comment.

### 7.4 Alerts and monitoring

- `ALERT_CODES` (D36) covers every code the keeper, indexer and API raise today (`lateTrade`, `headGap`,
  `indexerLag`, `dayVoids7d`, `dayVoidStop`, `voidLossStop`, `poolSolvency`, `poolReserve`, `i1`, `i2`,
  `lateSettlement`, `readUnavailable`, `startBlockAfterAssets`, `reorgBeyondWindow` and the rest), each with
  severity and owner. The status page and the runbook's alert table are generated from it.
- Routing (D37): `ALERT_WEBHOOK_URL_CRITICAL` and `ALERT_WEBHOOK_URL_WARN`, with the current single variable as the
  fallback for both. A `monitorStale` critical alert fires when the monitor has not completed a run for 5 minutes,
  raised by the API from `service_state`. The external uptime check calls `/v1/status` and alerts when the cursor
  is older than 2 minutes; its provider is a team item.
- New monitor checks: a pending multiplier change on a listed token for today or tomorrow (warn, T6 and T13), and a
  `CrossCheck` with round 0 when the keeper sent a non-zero round (warn; the fixed `CL_GAS` item from M4 §10).

### 7.5 Proxy trust and scale-out notes

- Trusted proxies: explicit CIDRs on 4663 (D38); a warning, once, when a trusted peer omits `X-Real-IP`; the MCP host
  must be inside the API's list, which the live launch check verifies.
- Scale-out (D39): `infra/README.md` gains a section with the design for a second API instance (buckets in a shared
  store keyed as today, the relay sender's nonce under a database lock, the stream fed by `LISTEN` on each
  instance), and the triggers: sustained CPU above 60%, p95 latency above 500 ms, or a need for zero-downtime
  restarts. MCP-side limits follow the same store.

### 7.6 Keeper before 4663

From M4 §10, all done in M8b (D41):

- discovery through `@closari/service`'s adaptive pager, with address filters, shrinking chunks, best-effort
  discovery kept apart from the oracle steps, and an alert on an empty token list;
- snapshot reads with a concurrency limit, claim and deferred reads that fail on their own, all pinned to the head
  block;
- a stuck transaction stops further sends for the tick and is replaced at the same nonce with a fee bump;

- a throwing monitor run keeps that tick's new trades;
- the in-memory maps are pruned by finished days.

### 7.7 Backups

- `infra/backup/`: a systemd timer and script that dump the API-owned tables nightly and the whole database weekly
  with `pg_dump -Fc`, encrypt with a public key (the private key stays off the host), and copy to an off-host target
  (team item). Retention 14 days.
- A CI step restores a dump into a fresh database and runs the API's database tests against it.
- The runbook covers a full rebuild: restore the API tables, re-index chain tables from `START_BLOCK` (archive RPC).

### 7.8 Host, deploy user and CI

- Production units run as a `closari` service user with no sudo and systemd hardening (`ProtectSystem=strict`,
  `NoNewPrivileges`, `PrivateTmp`, a system call filter, memory limits), on the shared host in place of the devnet
  (D27, amended). `prepare-mainnet.sh` sets everything up beside the running devnet, `switch-to-mainnet.sh` replaces it
  and refuses unless every service's `--check` passes, `switch-to-devnet.sh` is the way back. nginx and the MCP server
  reach the API from loopback addresses of their own, because other projects run on the same host.
- M1 (e) (D28): `infra/README.md` documents the `rrsync` forced command for the site key, removes `deploy` from the
  `docker` group, and lists the GitHub settings the team must set (required reviewers on `production`, branch
  protection).
- The MCP service joins `docker-compose.yml` (M6 §11).
- CI: `mcp:e2e` joins the `services` job (M6 merge carry), `bun audit` joins `checks` (D48).

## 8. Mainnet deploy preparation (M8c)

### 8.1 Launch manifest

- `infra/launch/manifest.schema.json` and `infra/launch/manifest.example.json` (placeholders only) are committed.
  The real manifest lives outside the repository; `LAUNCH_MANIFEST` gives its path. Secrets never go in it: it
  names environment variables, and the live check reads them.
- Sections: chain (id 4663, RPC variable names, explorer); deployer address; multisigs (owner, guardian, treasury,
  and one for a team deposit if there is one) with owners and thresholds; timelock delays; token supply;
  staking tiers; fees (base, ramp, and the launch-period base fee with its end date); bounties (close, batch,
  listing); pool limits, opening amount, optional team deposit and bounty-fund amount; template (strike and edge bps); assets per ticker
  (token, `clFeed`, tick, `tieBandBps`, two budgets, `volBps`); calendar quarters; canary budgets;
  sign-offs (fee split, halt seconds, licence, legal and geofence source, external review report hash, replay
  report hash, `volBps` and fee launch values, real-wallet test run); service settings (domains, RPC providers,
  WalletConnect project id variable, alert routes, backup target, relayer caps and funding, keeper funding);
  launch date. Amended by the Chainlink settlement design (§13.3).

Amended when it was built (`scripts/launch/manifest.ts`; `bun run launch:manifest --check <path>`):

- **$CLSR is launched outside Closari.** `clsr: { stakingDeployer, token, symbol, holder }` replaces the token supply and
  the distribution multisig. `token` and `holder` are both an address, or both `null` while the token is not launched;
  mainnet may launch in either order. The staking tiers may be `null` only while the token is. `stakingDeployer` is a
  second fresh account, never the deployer: its contract at nonce 0 is the staking contract.
- **Verification.** `chain.verification` is Sourcify, always, and the explorer as well when its URL and the variable
  that holds its API key are given.
- **Host.** `service.host` is `"shared"`. The hot spare keeps its own field, and the sign-offs gain the rehearsed
  switch-over of the shared host.
- **Two kinds of fault.** An unknown key, a key given twice, a wrong type, a malformed or zero address, and anything that
  looks like a private key, a recovery phrase, a URL with credentials or another key refuse the file. The file's own text is
  searched too, because reading JSON drops the earlier of two equal keys. A value still marked `REPLACE`, or one that breaks
  a rule, is listed with who supplies it, all at once. A report hash is written `sha256:<64 hex digits>`.
- **Limits of the search for secrets.** The search for secrets finds common forms, not all of them. It misses a few percent
  of random keys and every bare key under 20 characters. Read the file before you pass it on. The other way round, it refuses
  some harmless text, such as a server name with several groups that mix digits and letters, or a contact written
  `name:user@host`; such text is reworded. An address, a date and a labelled hash always pass. So does a variable's name in an
  `...Env` field when it has an underscore and no part of 20 or more characters that mixes letters and digits. In a backup
  target, `user@host:/path` passes, with or without `sftp:`, `scp:`, `ssh:` or `rsync:` before it; with a password it does not.
- **Rules.** Fees, bounties, pool limits, template, tie band and volatility within the contracts' bounds; token, feed and
  tick as pinned in `contracts/config/assets.8453.json`; canary budgets at or below the launch budgets; one budget for
  every market of a stock, since a pool between two limits would list a day without its larger markets; the signed fee split
  equal to the code's; and:
  - the timelock has two delays: `launchDelaySeconds`, 1 hour to 48 hours, from the setup batch on, and `delaySeconds`, 48
    hours to 30 days, once the launch is stable. `finalDelayBy`, the latest day for the second, is 1 to 21 days after
    `setupDate`, the day of the setup batch, because the team's money goes in then; it may come before the launch. The setup
    is not after the launch date;
  - each multisig asks for 2 signatures or more, and neither itself, the deployer nor the staking deployer is among its
    signers; the owner and guardian multisigs share no signer, and the owner multisig is no guardian signer;
  - the two RPC variables differ, and so do the two webhook variables; the explorer's URL and the variable of its key are
    given together or not at all;
  - tiers rise strictly and each is 1 $CLSR or more, in base units;
  - the launch-period base fee is not above the base fee, and it ends 1 to 30 days after the launch date;
  - no sign-off is dated after the launch date;
  - the launch date is a full trading day inside core's calendar table. The listed quarters follow each other without a gap
    and hold the launch date, which is also the canary day (D26). Core's table covers each of them in full, and the quarter
    of the setup from the setup day on, since the setup batch sets no day that is over;
  - the replay window ends on the newest full trading day that is 7 days or more before the launch date (§6.2).
- **Strikes against the tick.** The factory skips an ABOVE market whose strike rounds to zero, or to the same tick as the
  strike before it. Neighbouring strikes must be a whole tick apart at a reference price of 50 USD, which is 100 bps with the
  0.50 USD tick. Then they differ at every price from 50 USD up; under it the check says nothing. Only the ratio of the two
  counts: with the tick of 0.10 USD that INTC and MSTR have on Base, the same rules hold from 10 USD up.
- **RANGE edges against the tie band.** The factory skips a RANGE market when an inner bucket is narrower than three tie
  bands, measured on edges rounded to the tick. For every asset and every two neighbouring edges, the manifest asks for that
  width at a reference price of 50 USD, with a whole tick taken off for the rounding. Edges that pass there pass at every
  higher price; the factory also takes lower prices, and there the check says nothing. With edges at ±1.5%, a tie band of
  50 bps passes, and one of 100 bps does not. The rule errs on the safe side: with a band of 50 bps it refuses edges at
  ±1.25%, which the factory skips only at prices under 40 USD, and at ±1%, which it skips only under 100 USD.
- **Amounts.** `--check` prints every amount in whole USDG, CLSR or ETH next to its field, so that a wrong number of zeros
  shows. The opening amount is 10,000,000 USDG at most. It also prints the largest budget that the opening amount carries,
  what the launch day can cost the pool at most, and the pool that the launch budgets need.
- **The launch as decided on 2026-12-24.** The user puts 100 USDG into the pool at the start. These amounts replace the ones
  of the small launch profile below, which stays here as the plan for a larger pool:

  | | Launch of 2026-12-28 | Small launch profile, until 2026-12-24 |
  | --- | --- | --- |
  | Stocks | NVDA, TSLA, PLTR | the same |
  | Markets per stock | one: above the price at listing, rounded to 0.50 USD (`strikeBps` `[0]`, `edgeBps` `[]`) | three, at ±1.5% |
  | Budget per market | 3 USDG, on the launch day and after it | 140 USDG, then 250 |
  | Most a day can cost | 9 USDG | 1,260 USDG |
  | Opening amount | 100 USDG | 5,000 USDG |
  | No listing with less than | 60 USDG | 2,800 USDG |
  | Top up when under | 69 USDG, back to 100 | 4,060 USDG, back to 5,000 |
  | Limit for all open markets | 2,000 bps | 5,000 bps |
  | Deposits of others | up to 10,000 USDG in the whole pool, closed until the owner opens them | none |
  | Bounties: close, batch, listing | 0.02, 0.01, 0.01 USDG, from a fund of 5 USDG | 2, 1, 1 USDG |

  Fees, the other pool limits, trading hours, volatilities, tie band and delays stay as they were. It needs the smallest market of one
  share (settlement design C42). The rules below hold for both; where they work out an amount, it is the one of the old
  profile. For 69 USDG the rule of "Opening amount" reads 3 / 5% + 9, and 3 / 5% + 6 = 66 for the last stock.
- **Small launch profile** (the example until 2026-12-24): NVDA, TSLA and PLTR; strikes at ±1.5% and one RANGE market with edges at ±1.5%, so
  three markets per stock; 140 USDG per market on the launch day, 250 USDG after it; pool limits of 500 bps per
  market and 5,000 bps for all open ones, both the contract's caps (M9 H10). AMD and MU join when the pool carries them (§8.7).
- **What a day can cost.** A market never costs more than its budget, so the budgets of one day count: 1,260 of 5,000 USDG on the
  launch day, 25%. The contract holds a day at `maxReservedBps`, 5,000 at the launch, its cap. A limit of 20% stood here while
  outsiders were to fund the pool, went when only the team did (M9 H10), and is back since 2026-12-24 (settlement design C44).
- **Least budget, per stock.** (The amounts are those of the old least liquidity of 100 shares. Since 2026-12-24 it is 1 share
  and every amount here is a hundredth: 3.92 USDG is enough for every market, and 0.70 USDG for one at even prices.)
  A market opens only when its liquidity reaches 100 shares, and that depends on its lowest
  opening price. A wild stock spreads its prices, a calm one does not, so the manifest works the least budget out from each
  stock's `volBps` and the template. For the profile's three markets, measured with the contract's own `PriorMath` and rounded up to a cent: AMD and MU
  115.47 USDG, TSLA 118.11, NVDA 118.89, PLTR 125.36, META 140.33, AMZN 154.25, GOOGL 163.47, AAPL 174.88, MSFT 195.38, QQQ
  216.71, SPY 271.83. No opening price is under 2%, so 391.202301 USDG is enough for every market. Farther strikes ask for
  more.
- **The tick can ask for more.** These numbers take the strikes as the template says. The factory rounds them to the 0.50 USD
  tick, which can move them away or make the middle bucket narrower. A stock whose budget is close to its least then loses a
  market on some days: PLTR at 130 USDG would lose its RANGE market at about 22% of the prices from 100 to 150 USD, and at 13%
  from 150 to 200. That is why the launch day has 140 USDG, which opens all three stocks at practically every price from 100 USD
  up. The live check computes the markets at the real price.
- **Largest budget.** Liquidity above 1,000,000 shares is refused as well, so no budget is above 693,147.180559 USDG.
- **Opening amount.** The pool takes a market only while its budget is within `maxBudgetBps` of the pool's value and all open
  budgets are within `maxReservedBps`. `pool.openingAmount` must cover the launch day in two cases (M9 H12):
  - after a day that cost the pool all it can: budget / `maxBudgetBps` + the cost of a full day. Without that, one bad day
    would close the markets;
  - for the last stock of a day, when trades have pushed the value of the stocks listed before it as low as they can: the
    larger of budget / `maxBudgetBps` and day / `maxReservedBps`, plus the budgets of all stocks but the last. With less,
    trades of a few USDG keep the last stock from being listed.

  For the profile that is 140 / 5% + 1,260 = 4,060 USDG, and 3,640 for the last stock; the example opens at 5,000. The launch
  check compares it with the pool's real balance before listing starts. The same rule at the launch budgets, 7,250 USDG, is a
  problem marked as needed later: it does not hold back the launch day.
- **Depositor.** `pool.depositor` is the only account whose deposits the pool takes. Left out, it is the treasury multisig. It
  is no deployer. A wrong one can never be corrected, so the deploy refuses one that is none of
  the three checked multisigs, and shows it before the phrase.
- **External review.** `signoffs.externalReview` holds a report's hash, or `accepted` with the words "launch without an
  external review"; both have a name and a date (M9 H8).
- **What is missing at the launch.** `service.hotSpare` with `service.keeper.spareFundingWei`, and `service.backupTarget`, can
  be null. Each then needs its words in `signoffs.reducedOperations`, with a name and a date; without them it is a problem,
  and so is an acceptance of something that is there. `launch:check` shows a notice.
- **Halt.** `signoffs.halt.at` is `"open"`: trading in a day's markets ends when that day's session opens (M9 H1).
- The schema file is generated from the zod schema, and a test keeps the two equal.

### 8.2 `DeployMainnet.s.sol`

`bun run launch:deploy` runs it. Solidity never reads the manifest: `scripts/launch/input.ts` checks it and writes the values the
scripts need, with the manifest's sha256, to `contracts/launch/input.json` (git-ignored).

- **Refuses** unless: the chain id is 8453; `input.json` has the sha256 of the manifest as it is now; the sender is the
  manifest's deployer and its nonce is 0; the staking deployer's nonce is 0; both timelock delays are within the manifest's
  rules; every multisig passes D23 and is a plain Safe (below); USDC, Permit2 and Coinbase's oracle registry have the code hashes pinned in
  `contracts/config/chain.8453.json`; NVDA and every launch stock have the one-byte code of a B20 token; each Chainlink proxy passes the
  checks of `setAsset` and D10 (the factor of 2 against the replay's last close stays with `feed-check --closes`); and, once
  $CLSR is in the manifest, the token has code, 18 decimals, a supply and the manifest's symbol, and delivers the exact amount
  in a `transferFrom` and a `transfer` of the holder's whole balance, tried on a state that is dropped.
- **A plain Safe.** The proxy and implementation code is that of Safe 1.3.0, 1.4.1 or 1.5.0 (`contracts/config/chain.8453.json`),
  with no module, no guard for transactions or modules, and no fallback handler or one of Safe's own. Whoever creates a Safe
  can add these, and nonce, owners and threshold do not show it. A module acts without signatures. A Safe passes unknown calls
  on to its handler as the caller, so with the timelock as the handler anybody could propose.
- **Made as Safe's app makes it.** Code that ran while a Safe was made can hide an owner or a module that no getter shows. So
  `scripts/launch/safe.ts` finds the creation of every multisig on the chain and refuses unless one of Safe's factories made it
  with one of Safe's implementations, and its one `SafeSetup`, in the same transaction, ran no code but Safe's own
  `SafeToL2Setup`. After that nothing can change a Safe whose nonce is 0. This needs an archive node.
- **Eleven transactions**, nonces 0 to 10: `PriorMath`, `MarketSettlement`, the `LMSRMarket` implementation, `Timelock`,
  `Timelock.initialize` (D20), `ExchangeCalendar`, `StockTokenAllowList`, `HousePool`, `FeeRouter` (treasury multisig),
  `SettlementOracle`, `MarketFactory` (guardian multisig). The libraries are deployed by the script itself, and forge gets their
  predicted addresses with `--libraries`, so it deploys nothing on its own. The script refuses when it was linked otherwise.
- **$CLSR and staking.** `ClsrToken` is never deployed to mainnet. The factory stores the address that the staking deployer
  creates at nonce 0. `DeployStaking.s.sol` (`bun run launch:deploy --staking`) puts `ClsrStaking` there once the token exists,
  right after the main deploy or later. Its code hash is compared with this build's and written to `4663.json`.
- **Prediction.** `bun run launch:predict` writes `contracts/deployments/4663.predicted.json` from the two deployer addresses;
  it is reviewed and committed before the broadcast. `--spare <address>` adds the prediction of a second fresh deployer, so
  that a failed transaction, which uses a deployer up, costs no second wait for CI. After it, the code on the chain is compared with this build, the script's
  checks run once more on the chain, and every transaction is found there by the deployer's nonce (success, address). Only
  then `4663.json` is written: addresses, the three multisigs, the opening
  block, transaction hashes, the commit and the manifest's sha256.
- **The build.** `contracts/deployments/code-hashes.json` holds the hashes of every contract and of the two scripts. CI builds each
  commit from the lockfile and fails when the file says anything else. The command compares its own build with the file, and the
  linked code with that build, before anything is sent. A live broadcast also asks GitHub whether CI has accepted exactly this
  commit, and stops when it has not or when that cannot be read. It asks by the repository's number, which a new name or
  owner does not change. Forge gets a clean environment; a `FOUNDRY_*` variable or
  a `contracts/.env` stops the command.
- **Sending.** Without `--broadcast` the command only simulates. With it, a phrase is typed in full on every chain with the id
  4663, a local one too; for staking it names the token. A chain that is not a local anvil node also asks for the committed
  prediction and a clean tree. The deployer needs twice the simulated gas in ETH. Forge signs with a hardware wallet or a
  keystore; no private key is ever read, asked for or printed. Transactions go out one at a time with the gas that the node
  estimates. Rehearsals and live runs share no folder, and a rehearsal is never signed with a real account: its transactions
  would be valid on the live chain.
- **A deploy that stopped.** Forge's `--resume` is not used: it sends saved transactions, of a simulation too, without running the
  script. `--continue` reads the deployer's nonce n from the chain, compares the code that is there and the input of every
  transaction with what this build and manifest give, makes every refusal again, and sends steps n and later. The command says
  which case it is: nothing sent; some sent, go on; an answer lost, go on; a transaction waiting; the chain and the manifest
  disagree, stop; a transaction failed. In the last case the deployer is used up: a new account goes into the manifest and the
  prediction. The staking deployer can stay. No multisig sends a transaction until the record is written: the rest of the
  deploy would refuse it.
- **Several nodes behind one RPC.** Reads that belong together name one block and are repeated for some seconds. "Failed" is said
  only when the step's transaction was found and says so; otherwise the node does not show it yet, and the command says that.
- The deployer sets no parameter, needs no USDG, and has no role and nothing to renounce. USDG that somebody sends to it stops
  nothing: its address is public before the deploy, so such a rule would let anyone block it.

### 8.3 Launch configuration batch and calendar tooling

- `bun run launch:batch <what>` writes the file for one step, which the signers open in Safe's Transaction Builder. It reads
  the chain, tries the calls on a copy of it, runs every check of §8.4 on the result, and writes no file when one fails. It
  says what each call does in the words of the alert that a proposal raises, and refuses a step that comes too early or
  twice. It sends nothing.
- **Every signer reads the file.** `bun run launch:read <file>` says the same lines from the file alone, on the signer's own
  computer: the multisig it is for, and the contract, function, receiver and amounts of each call. Somebody may have changed
  the file on its way, and Safe's checksum has no key and leaves the title out. So it prints nothing of the file as it
  stands: it refuses every title that `launch:batch` does not write, every Safe that is none of the three in the deploy's
  record, and a trial file that does anything else than the trial. Last it prints a hash of the calls (80 bits, over the
  chain, the Safe and each call), which `launch:batch` printed too and which the signers get another way than the file. It
  takes a file only in the exact text that `launch:batch` writes, because the app could read a value written in another way
  as something else.
- **What waits in the app is what they sign.** With `--nonce` the command works out the safeTxHash, the domain hash and the
  message hash that Safe's app and the hardware wallet must show for these calls: one call as it is, more calls as a delegate
  call to MultiSendCallOnly of the Safe's version, as the app's source code does it. Every signer compares them in the app
  and on the device. The rehearsal compares them with `getTransactionHash` of Safes 1.3.0, 1.4.1 and 1.5.0. The deploy's
  record has the version of each multisig, so this needs no RPC; with one, the nonce is compared as well. All launch commands
  leave out characters that a terminal obeys instead of showing. In Safe's app the calls with single values, the money's
  among them, show their function and arguments. A rehearsal writes to another folder (`contracts/launch-rehearsal`) with
  "REHEARSAL" in the title, and no deploy starts while such a file lies in `contracts/launch`.
- `--try --safe <address>` writes a file with two calls that change nothing. Before the launch the signers of each multisig
  execute it with a throwaway Safe of the same owners and threshold: the guardian and the depositor are final once deployed,
  and nothing else would show in time that they cannot sign.
- `--setup`, for the owner multisig: one ERC-7821 batch in the timelock with the calendar from the setup day to the end of the
  last quarter, every asset, the template, fees, bounties, staking tiers (only once staking is live), pool limits and the
  listing bounty, and last `Timelock.setMinDelay(launchDelaySeconds)`. `propose` and `execute` are one transaction of the
  multisig. The end-to-end test sends it through a Safe 1.5.0 and the multi-send contract of Safe's app.
- **Setup without a wait.** While the delay is 0, `propose` with delay 0 and `execute` work in the same block, also inside
  one multisig transaction. Checked with a forge test on solady's `Timelock` and every call of the batch: 3.4 million gas
  for 12 assets and 62 sessions, calldata not counted. If one call fails, all of them are undone and the delay stays 0.
- **A new delay does not reach older proposals.** The timelock stores the time from which a proposal can be executed when it
  is made. A proposal left over from the setup stays executable at once, by anyone, whatever the delay is later. So nothing
  else is proposed while the delay is 0, and after both delay changes the check asks that no proposal is pending. The
  owner or the guardian multisig cancels one that is.
- Later, for the owner: `--budgets launch` and back with `--budgets canary`, `--final-delay`, `--only tiers`, and `--correct
  <canary|launch>`, which compares every setting with the chain and proposes only what differs from the manifest. Each writes
  the proposal, and the execution that anybody can send once the delay is over, as a file and as a `cast send` line.
- **The pool's money** (M9 H11, H12), for the depositor: `--test-deposit` (10 USDG), `--test-withdrawal` (half of it back),
  `--fund` (the rest of the opening amount), later `--top-up <USDG>`; for the treasury: `--bounties`, which fills the
  bounty fund up to the manifest's amount and never above, since nothing takes it out again. A deposit is approve and
  `deposit` with the depositor as the receiver, and asks for at least 99% of today's shares. The steps are held to this order.
  A withdrawal that would leave fewer than 1,000,000 shares (about 1 USDG) is refused, because the 1,000 shares that belong
  to nobody would then take a real part of what comes in later. `--withdraw <shares>` pays at once from the free cash (`now` takes all of it that can go), and
  `--withdraw all` goes through the queue. The receiver is always the depositor.
- **The pool's level** is its free cash and the budgets in open markets together. Listing a day moves budgets from the one to the
  other, and trades touch neither, so the figure stands still from one evening's last sweep to the next. It has to carry a
  worst day and the listing after it: 69 USDG at the launch (4,060 in the plan before 2026-12-24). `bun run launch:pool` says in one line whether to top up and by
  how much, at the settings of the chain; `launch:post-config` prints it too. From 9:00 ET until a traded day's last sweep it
  names no amount: the pool takes no deposit then, and what the day costs is not known.
- **USDG sent with a plain transfer** counts nowhere. `--book` calls `HousePool.bookTransfer()`, which only the depositor can,
  and which needs 1,000,000 shares: a normal deposit comes before it.
- **A correction has two proposals**, one for the calendar and one for everything else, in one file and with a second step
  each. `ExchangeCalendar.setSessions` refuses a day that has markets, and one such day undoes the whole proposal, while
  anybody can list a day right after the bell before it (audit of 2026-12-23). So the calendar's part leaves out the days
  that have markets, and those that somebody could list within the delay and 12 hours, unless listing is paused or the
  guardian leaves that day out for every stock. The checks of §8.4 let a listed day keep its times and name it.
- For the guardian: `--pause` and `--resume`, `--cancel <proposal>` (the owner can as well), `--skip` and `--unskip` a stock's day or
  every day from one to another (a stock whose feed has died cannot be taken off the list),
  and `--void` with a reason that is published directly after the void was executed, never before: whoever knows of a void while
  trading is open buys the cheap side and gains for sure. A pause, a cancel, a skip, a void and a withdrawal are possible at any time,
  also while a value is wrong or a proposal is pending. They read only the newest state, so they do not depend on a search
  through the timelock's events, which the other commands make in parts of 100,000 blocks, or fewer if the RPC refuses.
  `--resume` is not possible at any time.
- `apps/calendar` (D46): `calendar batch --quarter 2027Q2` builds the next quarter's sessions from core's tables and
  prints the diff against chain state for signers; `calendar skips --from <file>` builds the guardian batch.

### 8.4 Checks

- `test/fork/PostDeploy.t.sol` reads `deployments/4663.json` and `launch/input.json`, and asserts: every link and immutable;
  the timelock's delay (0 until the setup batch) and its roles, compared as whole lists (no admin, one proposer, open executor,
  two cancellers), so that no deployer holds one; guardian and treasury; every code constant against the manifest's sign-offs
  (fee split 8,000 / 1,000 / 500 / 500, `HALT_BEFORE_CLOSE`) and the design (the caps, `CL_STALE_MAX`, `JUMP_FACTOR`, the band
  bounds `MIN_TIE_BAND_BPS` and `MAX_TIE_BAND_BPS`, `SETTLE_DELAY`, `SETTLE_WINDOW`); no asset listed and no session set before
  the setup batch. The deploy script makes the same checks on its own simulated result, before anything is sent.
  `bun run launch:post-deploy` runs it and fails when a file is missing; in a normal fork run it skips.
- `bun run launch:code` compares the runtime code of every deployed contract with this build's, byte by byte, with library
  addresses and immutables filled in, and then reads each immutable through its getter. It names the contract, the offset and
  both values. A plain code hash cannot do this, because of the immutables.
- `bun run launch:post-config` runs `test/fork/PostConfig.t.sol`, which asserts that every configured value equals the manifest,
  that no other day and no other stock token is set, that the multisigs are still plain Safes with the manifest's owners and
  thresholds, and that the timelock's delay is the one of the phase (never 0). The command then reads the timelock's events
  since the deploy. It fails while a proposal can still be executed, and when one was executed that no file of `launch:batch`
  had: it may have set something that no list of values covers. The ids of the files are kept in
  `contracts/deployments/4663-proposals.json`, which is committed. A manifest that was changed after the deploy gets a notice. After the setup it takes no option; later `--budgets launch` and `--delay final`. It passes
  before money goes into the pool and before anything is announced.
- **Forge keeps no chain state on the disk** (`no_storage_caching` in `foundry.toml`). It would do so by chain id and block
  number. A rehearsal has the id of the live chain, so its state could answer for the live chain later.
- Both run in the dry runs and against the real deployment, and are the Backend §11 acceptance "post-deploy test
  proves the deployer has no roles and every parameter matches the spec".

### 8.5 Dry runs

- `bun run launch:dry-run` rehearses the launch on a copy of the live chain at its newest block (D25). It runs the commands of the
  runbook as processes of their own, from the practice Safes to the evening of the launch day: the chain's own factories
  make the multisigs, the deploy loses its connection after a random transaction and goes on, every file goes through a real
  Safe and the multi-send contract, a foreign proposal is cancelled, and the day is listed, traded, voided in part, settled,
  swept and topped up with the real USDG, stock tokens and feeds.
- **Its limits.** A copy gets no new rounds, so the newest real round of each feed gets a new time in the aggregator's storage;
  the price stays the real one, and the settlement price equals the reference price. The keeper, the site and the host are
  not part of it. The dates move to the next launch day that can still be prepared.
- It prints one line for each step, and writes everything that a person would see to `contracts/launch-rehearsal/rehearsal.log`.
  The first RPC may be the public one. State that it has dropped comes from `RPC_4663_ARCHIVE`, with a count and a limit.
  Nothing that could send a transaction is passed on to either.
- CI runs it against a stand-in with the same code (`launch:e2e`). Before the launch it runs on a host that reaches 4663, and once
  more with the real manifest (`--manifest <path>`); the log goes with the go decision.

### 8.6 Source verification

- `bun run launch:verify` builds one request in the compiler's standard JSON for each contract: its own sources, the settings with
  `bytecodeHash: none`, and the linked libraries. It compiles each one alone with the compiler that it names, and the result
  with the constructor's arguments has to be the creation code that the deploy sends. Nothing is sent. The rehearsal runs it.
- `--send` publishes after the deploy, never before and never from a rehearsal. Sourcify serves 4663 without a key (checked
  2026-12-23) and compares creation and runtime code with the chain itself. The explorer, a Blockscout, fetches Sourcify's
  matches by its own documentation, and gets the sources directly when the manifest names its API and the variable of a key.
  Etherscan serves 4663 on a paid plan only and is not used.
- A market is Solady's minimal proxy. Blockscout's `eip_1167.ex` lists exactly this code, so it leads to the implementation.
- Nothing in the launch waits for this step.

### 8.7 Runbooks

`infra/runbook-launch.md`, public, placeholders only:

1. **Before deploy.** `launch:check --offline` passes; release-strength runs green on the deploy commit; replay
   report gates met; review sign-off recorded; dry run on the real manifest passed; predicted addresses reviewed.
2. **Deploy.** The user broadcasts `DeployMainnet` from the fresh deployer on a hardware or offline signer. Then
   `PostDeploy`, verification, and the deployer key is retired.
3. **Configure.** Right after the deploy the guardian pauses listing, because anyone may list a day. Then the owner multisig
   proposes and executes the setup batch with canary budgets (3 USDG per market, D26; 140 before 2026-12-24), in one transaction. `PostConfig`
   passes: the delay is now 1 hour and no proposal is pending. Only then the treasury funds the bounty balance and the pool,
   with the files of §8.3 and never with "Send": 10 USDG, a part of it back, and then the rest.
   Every tick leaves the token well above 20 ticks (settlement design §8): below that it cannot list, and a new tick waits for the
   timelock.
4. **Services.** Indexer from the deploy block, API, keeper and hot spare on separate infrastructure, MCP; status
   page shows the cursor at the head; `launch:check --live` passes.
5. **Fund the pool.** The depositor, the treasury multisig unless the manifest names another, puts in the opening amount. The
   guardian resumes listing only when the pool's real balance reaches it. The launch day must be listed one hour before its
   session opens at 9:30 ET. The factory's rules: a listing that the pool cannot carry in full reverts and stays possible, so
   no day is listed in part for want of money; no listing while deposits are frozen; no listing in the last hour before the
   open. If the amount is not there in time, the launch date moves: the manifest gets the new dates and is checked again.
6. **Launch day D, the canary day.** `LAUNCH_DATE` set; the launch-period base fee in force; canary budgets, 3 USDG per
   market (140 before 2026-12-24). Pass: every token-day settles from a round with no void other than `TIE_ZONE` or `CORP_ACTION`, and no alert above
   warn.
7. **Raise the budgets, the same evening at the earliest.** (Since 2026-12-24 the budgets of the canary day and the launch
   are the same, 3 USDG. This step does not apply while the pool is open to others: larger budgets need a new pool, settlement design §8.1.) The keeper lists the next day as soon as the last one is final,
   and a listed day keeps its budgets. So the guardian pauses listings before D closes. After the pass, and only if the pool holds the
   amount of the next step, the owner multisig proposes the new budgets, and one hour later anyone executes. If it does not,
   the budgets stay as they are. The guardian then resumes listings, in time for the next day to be listed before 9:30 ET.
   Without the pause the next day still runs at the old budgets, and the new ones count from the day after.
8. **Final delay.** Once the launch is stable, and by `finalDelayBy` at the latest, the owner multisig proposes the 48 hours;
   one hour later anyone executes. `PostConfig` passes again, with no older proposal pending (§8.3). The site, the funds guide,
   the MCP text and the README then say 48 hours.
9. **End of the launch-period fee** on D+14: proposed ahead of it by the delay in force, 48 h if step 8 is done.

**On Base (2026-12-26):** 100 USDC in the pool, 2 USDC a market, one market for each of six stocks, 12 USDC a day at most. The
team tops it up to 100 when it is worth less than 72 after the evening's sweeps: a whole day under 20% of the pool is 60, and the
day before can have cost 12. Under 60 not every stock can be listed, and under 40 none.

The plan before that, for Robinhood Chain: 100 USDG in the pool, 3 USDG a market, one market for each of three stocks, 9 USDG a
day at most (§8.1), a mark of 69 and a floor of 60.

Growing with the pool. (The plan for a pool that only the team funds. While others deposit, budgets stay at 3 USDG a market:
settlement design §8.1.) Stocks, then budgets and strikes rise with what the team puts in. For three markets per stock and pool
limits of 500 and 5,000 bps, by the rules of §8.1 (`poolCarries` in `scripts/launch/pool.ts`):

| Pool, USDG | Budget per market, USDG | Stocks at most | Most a day can cost, USDG | Of the pool |
| --- | --- | --- | --- | --- |
| 4,060 | 140 | 3 | 1,260 | 31% |
| 6,300 | 140 | 5 | 2,100 | 33% |
| 7,250 | 250 | 3 | 2,250 | 31% |
| 11,250 | 250 | 5 | 3,750 | 33% |
| 14,500 | 500 | 3 | 4,500 | 31% |
| 22,500 | 500 | 5 | 7,500 | 33% |
| 45,000 | 1,000 | 5 | 15,000 | 33% |
| 90,000 | 2,000 | 5 | 30,000 | 33% |

The rows with five stocks were corrected on 2026-12-26: they left room for the largest market after a worst day, and not for the
whole next day, where the day's sum decides.

The cost is what traders win if every market goes against the pool, fees not counted. The stocks join in the order NVDA, TSLA,
PLTR, AMD, MU. In the plan before 2026-12-24 calmer ones needed larger budgets (§8.1): with 140 USDG per market, no day can be listed once the pool is worth
less than 2,800 USDG. The team would have topped it up to 5,000 when it was worth less than 4,060 after the evening's sweeps. A deposit works only between the last sweep
and 30 minutes before the next halt.

`infra/runbook-incidents.md`:

- **Pause.** The guardian calls `setListingPaused(true)`: no new markets; live markets keep trading, settling and
  paying. The guardian may void a market before its halt (whole-life time-weighted price). Nothing pauses claims,
  sells, sweeps or LP exits, by design.
- **Services.** Relay kill switch, keeper stop, API geofence to `strict`, site banner.
- **Safety stops** (Backend §12): a recompute mismatch, an I1, I2 or I7 alert, the day-void stop or the void-loss
  stop: pause listings, then investigate.
- **A listing is refused.** `ReferenceStale`: the feed has not written for 87,300 s; over a weekend wait for Sunday
  20:00 ET, on a weekday check the feed. `BadReferencePrice`: compare the answer with the market. Below 20 ticks: propose
  a smaller tick (the delay in force). Beyond a factor of 2 of the previous close: after a real move nothing is needed, the next day
  lists; with a wrong feed the guardian skips the days (`setSkip`) until it is right.
  `SweepsPending`, `ReserveCapExceeded` or `QueueFirst`: yesterday is not finished in the pool. Settle or, after 18:00
  ET, void the day that is left, then distribute, sweep and process the queue; anyone can send each step. If everything
  is swept, the pool is too small for a full day: deposit, or lower the budgets (the delay in force). `NoMarketsOpened`: at the
  launch profile's numbers it means the same, a pool that is too small. `TooLate`: the session opens within the hour, the day
  is lost.
- **After an oracle pause.** The latest round is the one held from before the pause. Keep listing paused until the feed
  has written a new one.
- **Early-close days.** The keeper leaves them out, but anyone can list them. The guardian skips each one (`setSkip`) that
  should not trade; the next is 2026-12-24.
- **After a `BAD_PRICE` void.** No close bounds the next listing. Check the feed at once, and skip the next day while its
  answer is wrong.
- **A split of a listed token.** Read the feed's rounds around it before the next day is listed (`security/triage.md`,
  "The feed's rounds across a split"); skip that day until this is done.
- **A dividend step of a listed token.** The issuer sets the new multiplier on the evening before the ex-date. In the 30
  days to 2026-12-21 that was at about 20:15 ET, once at 21:13, hours after the keeper had listed the day, so all six
  of these days voided `CORP_ACTION`. The rule: a day whose eve or whose session holds a step is skipped before the bell
  of the trading day before (`setSkip`), and is listed only after the step has been applied, which `uiMultiplier` shows.
  From about 21:30 ET the guardian can lift the skip, and the keeper then lists the day with the new multiplier; without
  that the day stays skipped. Whoever foresees such a void gains at the expense of others (audit of 2026-12-23, M-1).
  Nothing is needed at the launch: TSLA and PLTR pay no dividend, and NVDA's next step is expected in March 2027.
- **Bad proposal.** The owner or guardian multisig cancels it before it can be executed: within one hour during the launch
  period, within 48 h after it. Every proposal must raise an alert at once, or nobody knows that the hour has started.
- **Rollback.** Contracts are immutable. A logic fault means pause listings, let live markets end, deploy a new
  version with a new manifest, and point services at it; old markets run to completion.
- **Wind-down** (Backend §12): pause listings, markets settle, the queue empties at exact NAV, the keeper pushes
  deferred claims for 90 days, claims never expire.
- **Key loss or compromise** for keeper, relayer and multisig signers, and the alert and backup restore steps.

### 8.8 WalletConnect

The site gains a WalletConnect source (D47), loaded only when `VITE_WALLETCONNECT_PROJECT_ID` is set, behind the
existing source interface, with exact pins. The CSP builder adds the relay origins only in that case, with a test
for both configurations. The connect dialog's WalletConnect entry appears only then (M5b B40). The project id is a
team item.

## 9. External review package (M8c)

`security/review/`:

| File | Content |
|---|---|
| `README.md` | What Closari is, the commit pin and tag, how to build and run every suite, toolchain versions |
| `scope.md` | In-scope files with line counts and sha256 (D44); out of scope: vendored interfaces, mocks, `DeployLocal`, services unless chosen |
| `threat-model.md` | Actors, trust assumptions and T1 to T13 restated for the code as built (a public paraphrase of Backend §7 and §8) |
| `known-issues.md` | Every accepted residual: the `triage.md` rows (coverage artefacts, buy gas, `CL_GAS` stipend, an aggregator switch inside the settle window, an SVR cutoff above the settle delay, a listing held back by the reference guards, by an unswept day or by a full pool, delisting needing a live feed, the launch token's own rules, and the open assumption about a feed's rounds across a split), LP shares sent straight to the pool stay locked, the foreseeable-void residual (T13), void pays a time-weighted price, the ±0.5% precision of the Chainlink price at the bell, the higher void rates (Chainlink settlement design §6.3), a single source with no cross-check, the proxy owner's power over the feed (aggregator changes, an access controller, the deviation threshold), the `updatedAt` rule excluding rounds observed before the bell but written after it, an aggregator address registered as a feed (rejected by the proxy-shape check), sequencer timestamps, USDG issuer controls, the indexer owner's privileges |
| `invariants.md` | I1 to I17: statement, where asserted, which suite and handler |
| `outcome-labels.md` | The §5.6 audit table |
| `deployment-diff.md` | `DeployLocal` against `DeployMainnet`: mocks replaced, timelock delay and roles, seed moved out, supply and parameters from the manifest, predicted addresses |
| `static-analysis/` | Slither and Wake JSON at the pin, with the triage cross-reference |
| `coverage.md`, `release-runs.md` | Copied from the run at the pin |
| `self-audit/` | Link to `security/self-audit/` at the pin |
| `manifest.json` | Generated by `bun run review:package`: every file's hash, the commit, the toolchain |

The reviewer's target is 9/10 or above (Backend §11). Selecting and paying a reviewer, the review itself and its
sign-off are team items.

## 10. Launch gating (M8c)

### 10.1 `launch:check`

- `scripts/launch/check.ts`, root script `launch:check`. Exit 0 only when every blocking item passes. Every failure
  is printed with its item, what is missing, and who supplies it.
- `--offline`: no value of the manifest is open or wrong; the tie band is the one that the public texts state; the signed replay
  report is in the repository, covers 30 days of every launch stock at the launch profile, met every gate, and ran on this
  commit's contracts; the licence stands in every source file and has no open term (D50); the committed prediction is the
  manifest's; the tree is clean and CI has accepted the commit.
- `--live` adds: the code of every contract, `launch:post-config`, the pool's level and the bounty fund, every market of the day
  opening at today's prices, a second RPC on the same chain, the site with its security policy, the API's health, chain,
  relayer limits, depositor, pool cash and launch date, and the MCP server.
- What shows on the host or on a phone only (backups, webhooks, the outside watch, the spare keeper, the wallets) it asks a
  person, and takes only "yes". What it cannot read is open, never passed.
- A unit test runs the check against the example manifest and asserts the exact list of refusals, so the gate
  cannot pass by accident.

### 10.2 Items the check refuses without

| Item | Owner | Blocking |
|---|---|---|
| Pool opening amount; the pool's real balance reaches it before listing starts | team, checked by M8 tooling | yes |
| $CLSR supply and distribution plan; staking tier thresholds | team | yes |
| Fee split sign-off (80/10/5/5 as a fee split, Backend §13 item 15) | team | yes |
| Licence of the contracts: decided, BUSL-1.1 (D50); its sign-off in the manifest | team | yes |
| Halt time sign-off in the manifest: at the open (M9 H1, D17) | team | yes |
| Launch `volBps` and fee values (M2 carry) | team | yes |
| Multisig signers, multisig deployment on 4663, thresholds | team | yes |
| Legal review of the block list, and of a geo and ASN data source with its licence | team | yes |
| External review report, or the named and dated acceptance of a launch without one (M9 H8) | team | yes |
| Replay report on the launch window meeting every gate | team run, M8 tooling | yes |
| WalletConnect project id | team | yes |
| Production domains, DNS and TLS for site, API and MCP | team | yes |
| RPC providers: an archive primary and a second provider | team | yes |
| Explorer API access for verification | team | yes |
| The shared host switched over to mainnet (D27, amended); hot-spare host on separate infrastructure | team | yes |
| Keeper, spare and relayer ETH; bounty fund; relayer caps | team | yes |
| Alert routes (on-call channel) and uptime provider; backup target | team | yes |
| Real-wallet manual test run on the devnet (M5b §12) | team | yes |
| Launch date (fixed in writing at the go decision, Backend §12) | team | yes |
| Site builder address (M5b B14) | team | no (default sends the share to the pool) |
| npm publication of the MCP package (M6 D22) | team | no |
| Early-close feed behaviour observed (Backend §13 item 2) | team | no (early-close days stay unlisted) |

### 10.3 Kill criteria and safety stops

- **Changed on 2026-12-24 (user decision): the small launch has no growth thresholds.** With a pool of 100 USDG and three
  markets a day the figures below cannot be reached and say nothing. `KILL_CRITERIA.thresholds` is empty. `/v1/stats`
  goes on answering with the real figures, and its field `thresholdsNote` says: "This is a small test launch. Growth
  targets will follow when the pool gets larger." The figures below stay on record as those of the large launch. They
  are set again, by a decision, when the pool grows.
- **The safety stops stay as they are.** For the day-void stop it is now written down what counts: voided token-days in
  percent of the day's final ones, and a tie is no voided day. It voids one market, the stock's day is final at a price,
  and so it counts below the line only. The API and the monitor have always counted this way; tests pin it.
- `KILL_CRITERIA` in `@closari/core` (D43): D+14 unique trading wallets ≥ 250; D+30 cumulative gross volume
  ≥ 500,000 USDG; D+60 active markets per day (≥ 10 trades or ≥ 1,000 USDG gross) 7-day average ≥ 15. `/v1/stats`
  (M5a §8.10) and the site's stats page read it; a test pins the numbers to Backend §12.
- The safety stops are already monitor checks (M5a §7) and appear in `/v1/stats`; M8 adds their runbook actions
  (§8.7) and routes them as critical (D37).

## 11. Carried minors

From the M5a ledger and its final review ("rest to M8"), the M5b and M6 carry-forward sections, and M6's merge note.
M5b and M6 kept no separate ledger of review minors on their branches; their final-review fixes are in their commit
history, and what they deferred is in their specs (M5b §12 to §14, M6 §11). The M8a plan's task 1 re-read both
specs after `main` (with M5b and M6) was merged, and the M5a ledger's CROSS and carry lines; the rows after the M6
merge row are what it added.

| Source | Item | Decision |
|---|---|---|
| M5a T1 | `AlertBook.clear` and `settle` do not catch store errors | Do in M8b |
| M5a T1 | A timed-out `getLogs` is not aborted | Do in M8b |
| M5a T1 | No pause after an error halves the span | Do in M8b |
| M5a T1 | Second read client has retry count 1 | Accept (head-gap check only) |
| M5a T1 | Pager boundaries untested (9,000 logs, default max span, stuck reset, backoff cap, `from > target`) | Do in M8b (tests) |
| M5a T1 | Near-cap count includes merged logs | Accept (halves early, never skips) |
| M5a T2 | No Chainlink freshness helper in core | Do in M8a (replay needs it) |
| M5a T2 | `pricesAfter` validation is thin | Do in M8a |
| M5a T2 | SafeCast and unique-publish rules not modelled in the reference | Do in M8a (replay needs them) |
| M5a T3 | `fromTs` refuses date-only strings | Accept; documented |
| M5a T3 | `grants.sql` API table list hard-coded | Do in M8b (test against `API_TABLES`) |
| M5a T3 | `numeric()` accepts a JS number | Do in M8b (bigint or string only) |
| M5a T3 | Default privileges cover only the migrating role | Closed (runbook states the ownership model) |
| M5a T3 | Drift check compares with the latest snapshot only | Accept |
| M5a T3 | An unknown journal entry makes `migrate()` refuse without a clear start-up message | Do in M8b |
| M5a T5 | A reorg up to twice the window is repaired without a warning | Verify; if open, add a warn alert (M8b) |
| M5a T6 | `verifyBundle` throws on null array entries | Verify; if open, fix (M8a, core) |
| M5a T6 | A missing guardian-set expiry entry means "never expires" | Do in M8a: refuse instead |
| M5a T9 | Warn once when a trusted peer omits `X-Real-IP` | Do in M8b |
| M5a T9 | The copy check does not scan core's display-only units | Do with D49 |
| M5a T10 | Intents endpoint should prefer the relay row's mode | Verify; if open, do in M8b |
| M5a T11 | Single-flight key and tier re-reads | Do in M8b |
| M5a T11 | `isWrappedSignature` lacks a direct unit test | Do in M8b |
| M5a T12 | Stream: log and announce a gap on a market query timeout; trailing gap; shorter re-listen retry; failed re-LISTEN test | Do in M8b with the LISTEN client (§7.1) |
| M5a final | Indexer, as owner, can grant itself revoked privileges | Accept; known issue |
| M5a final | The API has no check-only start | Do in M8b (`--check`: config, schema, RPC, then exit) |
| M5a final | Hono 5, postgres.js 4, confirmations, archive needs, RLS, snapshot reads, indexes, alert constants, trusted proxies, reorg window | §7 (D29 to D38) |
| M5a ledger | Load-sensitive test timeouts (reorg suite) | Accept; raise a timeout only on a seen flake |
| M4 §10 | The pre-4663 keeper list | §7.6 (D41) |
| M4 §10 | `CL_GAS` round-0 alert | §7.4 |
| M2, M3 | Buy gas against target | Accept (D12) |
| M2 | Launch `volBps` and fee values | Team sign-off in the manifest |
| M3 | Real fixtures, feed ids | §5.5 |
| M1 (e) | VPS deploy user | §7.8 (D28) |
| M5b §13 | Shared banned-word list for the copy checks | Do with D49 (M8b) |
| M5b §13 | AppRouter-derived types and the real-stack smoke | On the M5b branch now; whatever is open at merge moves to M8b |
| M5b B16 | WalletConnect | Do in M8c (D47) |
| M5b §12 | Builder address | Team, not blocking |
| M5b §12 | Manual checks with real wallets | Team, blocking (§10.2) |
| M6 §11 | Shared copy word list | Do with D49 |
| M6 §11 | Compose `mcp` service | Do in M8b |
| M6 §11 | Devnet install of the MCP server | Ops step on the user's go-ahead |
| M6 D20 | MCP-side rate limits with a shared store | Defer after launch (D39) |
| M6 D22, §11 | npm publication; hosted endpoint domain | Team |
| M6 merge | `mcp:e2e` in the CI services job | Do in M8b |
| M5b ledger | API type: `status.ts` `usdg` shape differs from `usdg.ts` | Do in M8b (one shared type; a type-level test) |
| M5b ledger | API type: settlements `recompute_ok` typed `boolean`, the value is nullable | Do in M8b (type it `boolean \| null`; the site already treats null as unknown) |
| M5b ledger | API type: history arrays typed `string[]` with null holes | Do in M8b (type the holes or drop them at the source) |
| M5b ledger | API type: the settlements bundle carries unknown fields | Do in M8b (a typed bundle, no index signature) |
| M5b ledger | API type: widely inferred outputs | Do in M8b (explicit output types on the public routes, so a handler change shows in the wire type) |
| M5b ledger | API type: the stream message type is not exported | Do in M8b (export it; the site and the MCP import it) |
| M5b ledger | `cleanupTestDatabases` drops other sessions' `closari_t_%` databases on a shared container | Do in M8b (each run names its databases with a run prefix and drops only those) |
| M5a final CROSS | Outcome labels: M5b showed index 0 as "Yes"; every UI and tool must map ABOVE 1 = Yes, UPDOWN 1 = Up | Do in M8a (D8: one `outcomeLabel` in core, vectors asserted on the site, the API copy and the MCP) |
| M5a T4 | Two `eth_getLogs` pages may hit different lagging backends with `CONFIRMATIONS=0`; lost logs are not caught by the header-hash check | Do in M8b (D30: `CONFIRMATIONS=0` needs `RPC_PINNED_BACKEND=true`; the runbook says so) |
| M5a ledger | The 11 stock tokens in the nightly scan (224 against the 213 pinned) | Do in M8a (D9: re-run the scan where 4663 is reachable, commit the pin; the launch tokens stay unchanged) |
| M5b §12 | No real Pyth fixture: in-browser level 2 and 3 checks run on the synthetic accumulator | Do in M8a (D11: fixtures committed from the Hermes fetch in the shared-host task) |
| M5b §12 | CSP and wallets: extensions inject through their own worlds, so the CSP must not be loosened if a wallet breaks | Accept; any change needs a review (M8b security pass) |
| M6 §11 | After the M5a merge: run the MCP integration test, which skips without the API | Closed (the ledger records the recovery e2e at 11/11 on the devnet harness); CI wiring is the `mcp:e2e` row |

## 12. Tests and CI

| Area | Tests |
|---|---|
| Static | `check-static.ts` unit tests on sample Slither and Wake reports: a triaged finding passes, an untriaged medium fails, a changed location fails |
| Coverage | Per-file floor on a sample lcov: one file under 90% fails even when the total passes |
| Outcome labels | The vector file in core, site, API and MCP suites |
| Chainlink gates | Fork round location on the real SPY and NVDA proxies; the proxy shape and the aggregator agreeing with its proxy on every launch proxy; a listing against a real proxy at `latest`; the D10 feed check on recorded answers (unit) and live in the fork job |
| Replay | §6.8 |
| Services | Upgrade suites; RLS role tests (the API cannot write indexer rows or keys); snapshot consistency under a concurrent indexer commit; index presence; alert-code literal check; config refusals on 4663; keeper pre-4663 items each with a unit or e2e test; restore drill |
| Deploy | `DeployMainnet` refusals (wrong chain, nonce not 0, used multisig, shared owner, wrong threshold, codehash mismatch, delays outside the manifest's rules); the setup batch proposed and executed in one block; `PostConfig` fails while the delay is 0 or a proposal is pending; prediction equals deployment; `PostDeploy` and `PostConfig` on the CI dry run; a planted wrong value in each manifest section fails `PostConfig` |
| Launch check | The example manifest gives the exact refusal list; a complete synthetic manifest passes offline |
| CI jobs | `static-analysis` adds Wake and the triage gate; `checks` adds `bun audit`; `services` adds `mcp:e2e`; new `deploy-dry-run`; `release.yml` manual; nightly adds the newest-day replay (D53) |

## 13. Definition of done

**M8a.** Wake and the triage gate in CI with no untriaged high or medium finding; per-file coverage gate green;
release-strength runs green on the candidate commit and recorded; ten self-audit files; one outcome-label function
used by every surface; token pin refreshed; the D10 feed check passing in CI's fork job; the replay tooling and its
collectors complete with the synthetic end-to-end green in CI and a rehearsal report committed if
data allows; `triage.md` updated.

**M8b.** Every §7 item built and tested; services suites and e2e green on the upgraded stack; the 4663 measurement
script ready (its run needs the shared host); carried service minors closed per §11.

**M8c.** `DeployMainnet`, `LaunchConfig`, `PostDeploy`, `PostConfig`, the prediction file mechanism and the
verification script; the CI dry run green; runbooks written; WalletConnect behind config; `launch:check` built and
refusing on the example manifest with the expected list; the review package generated and the local tag made.

**Launch-ready** (outside M8 code work): every §10.2 blocking item supplied, the review signed off with fixes
merged, the launch-window replay passing, the real dry run passed, and the user's go decision. Only then does the
user broadcast.

## 14. Out of scope: team items

- A team deposit into the pool, if there is one; the $CLSR supply and distribution; staking tiers; fee split sign-off; licence;
  halt-time sign-off; launch `volBps` and fees.
- Choosing multisig signers, creating the multisigs on 4663, and holding their keys.
- Legal review of the access list; the geo and ASN data source and its licence.
- Engaging, paying and coordinating the external reviewer; the sign-off.
- The WalletConnect project id; domains, DNS and TLS; RPC providers (archive and second); explorer access.
- The go-ahead for the switch on the shared host; provisioning the spare host, on separate infrastructure; the on-call channel; the uptime provider; the backup target.
- Funding the keeper, spare, relayer and bounty balance.
- GitHub settings: required reviewers on `production`, branch protection, secrets.
- The launch-day market check of Backend §13 item 4, and any public claim that depends on it.
- Broadcasting the mainnet deployment, every multisig transaction, the go decision and `LAUNCH_DATE`.
- Publishing the MCP package; hosting the MCP endpoint.

## 15. Risks

- **Late parameter changes.** A halt-time or edge change after the review means a code change and a delta review;
  a large review fix in `LMSRMarket` may not fit its headroom (see `triage.md`) and would need code moved to a library.
- **Reachability.** This PC cannot reach 4663, so data collection, the token pin, measurement and the real dry run
  depend on the shared host or CI; the public RPC rate-limits.
- **Second analyser.** A young or noisy tool adds triage work; the fallback rule (D3) bounds the choice.
- **Library majors.** Hono 5 or postgres.js 4 may break the tRPC adapter or LISTEN behaviour; D29 keeps a fallback.
- **4663 behaviour.** Block times, reorg depth and sequencer timestamps are measured, not documented; a short
  measurement may miss rare reorgs, which is why D31 doubles the deepest seen.
- **Single API instance** and a hot relayer key at launch (D39); mitigated by the kill switches and caps.
- **Multisig on 4663.** Whether the usual multisig contracts are deployed on 4663 is unconfirmed (U); if not, the
  team deploys them, and D23's checks still apply.
- **Timelock delay.** Accepted by the user on 2026-12-22 for a launch without a week of waiting. During the launch period
  whoever controls the owner multisig can change parameters after one hour. In that hour's proposal they can give a listed token a price feed of their own, raise the pool's limits to the caps, take the
  guardian's right to cancel away and set the delay back to 0. Markets listed after that settle on that feed, and the pool
  pays. The money at risk is the team's. The same holds after the launch period with 48 hours instead of one. What limits it:
  - the hard caps in the contracts: one market gets 5% of the pool at most, and all open ones together 50%, which can be lost
    again the next day; fees, bounties and the split have caps of their own; a day already listed keeps its feed;
  - the guardian's cancel, which only helps if someone sees the proposal within the hour, so every proposal must raise an
    alert that reaches the guardian's signers;
  - `finalDelayBy`, the latest date for the 48 hours, at most 21 days after the setup. It does not move
    when the launch does. No contract enforces it: the monitor alerts when it has passed.
- **The pool can lose on any day,** and the team carries it. At the launch one day can cost it 9 of 100 USDG (1,260 of 5,000 in the
  plan before 2026-12-24).
- **WalletConnect** widens the CSP when enabled; D47 limits it to that build.
- **Legal risk** stays real and is not removed by the access list (Overview §10).
- **Settlement precision** (Chainlink settlement design §16). The price is usually within 0.5% of the official
  close, and it is not that close. The gap exceeded 0.5% on 2.5% of token-days on the old chain (SPY excluded), at
  most 0.76%, and on Base for the six launch stocks on 7 of 570, at most 1.37%. A market can then resolve differently
  from the official close when its strike lies between the two; it did on none of the 474 stock days with a winner. Disclosed in the copy; precise
  settlement needs a new contract.
- **More voids.** About 6% of ABOVE and 25% of RANGE markets void at the template of six strikes, and more with a strike at
  the price. Voids pay void prices, not cost. Since 2026-12-24 a tie pays the opening prices, which no trade moves
  (settlement design C43), so a likely tie no longer makes a push of the last hour's price worth anything.
- **Single source.** With no cross-check, a wrong but plausible answer within a factor of 2 settles. The guards catch
  outages, zero answers and scaling errors only. The monitor cannot compare against a second on-chain source.
- **Feed operator control.** The proxy owner can switch aggregators (a new phase, possibly mis-scaled at the start:
  covered by the jump and scale guards and the phase alert), set an access controller (reads would revert, every
  day would end `NO_PRICE`: a critical alert, and listings pause), or change the deviation threshold (the step-size
  alert and a timelocked band change, one hour behind in the launch period and 48 h after it).
- **Aggregator switch inside the settle window.** If the proxy owner switches aggregator after the bell and before
  the day settles, and the new aggregator already holds rounds at or before the bell, the stored price depends on
  whether the settlement lands before or after the switch. I18 holds (chain state at the settling block, never the
  caller); the keeper settles as soon as settlement opens, five minutes after the bell, and the phase-change alert
  fires. A known issue in `triage.md`.
- **An SVR cutoff above the settle delay.** The launch aggregators can hide a new round from their SVR proxy until a
  cutoff has passed. Settlement opens 300 s after the bell (`SETTLE_DELAY`), which covers any cutoff up to 300 s as
  long as fewer than the aggregator's `maxSyncIterations` newer rounds are still hidden (20 on NVDA's aggregator;
  Chainlink settlement design §4.1). A larger cutoff on Closari's own proxy, or that many hidden rounds, would still
  hide the close round at the earliest settlement; no launch proxy is an SVR proxy, and the D10 check and the
  phase-change alert are what would show it. A known issue in `triage.md`.
- **An aggregator registered as a feed.** The 4663 aggregators answer direct reads, so an aggregator address answers
  like its proxy but carries no phase; `setAsset` rejects it by the proxy shape (C16), and the D10 check repeats the
  test. A decommissioned proxy can be delisted only by pointing the asset at another live proxy in the same call
  (`triage.md`, "Delisting needs a live feed").
- **Heartbeat and schedule.** A feed that stops for more than about 24 h voids the day `STALE`. Feeds do not write
  from Friday 20:00 to Sunday 20:00 ET; no close falls in that gap, but a listing made in it can have to wait for
  Sunday evening.
- **Write delay.** A round observed before the bell and written after it does not count. One step at most.
- **Template and gates.** The template and void gates are controller defaults fitted to one 117-day window; the
  replay on the launch window can move them through the timelock before launch.

## 16. Interface change log

The Chainlink settlement change (`2026-12-21-closari-chainlink-settlement-design.md`, §10) is the one interface
change in M8: its four entries are in the M1 spec's change log, written by M8s before the interface edits. If a
review fix needs another, an entry goes into the M1 spec's change log before the edit, then `abi:write`,
`abi:freeze` and `abi:check`, as AGENTS.md requires.
