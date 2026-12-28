# Closari M5a: indexer, public API and monitor, design

Date: 2026-12-20. Status: written for the M5a plan with controller defaults; implemented on branch m5a (the user asked for the
project to be built without check-in questions, so every call below is recorded as a controller default). Builds on the M1, M2,
M3, M4 and M7 designs (`2026-11-21-closari-monorepo-m1-design.md`, `2026-11-21-closari-m2-lmsr-market-design.md`,
`2026-11-22-closari-m3-settlement-design.md`, `2026-12-18-closari-m4-keeper-design.md`,
`2026-12-18-closari-m7-pool-router-token-design.md`). The M1 spec's "Cross-milestone obligations" and "Interface
change log" stay binding, as do the M4 spec's §10 carry-forward items that name the indexer.

Sources: Backend §4 (stack, §4.1 alerts, §4.4 indexer, §4.5 API), §5 (schema), §7 (threat model, T5 and
T11), §10 (CI, pinning and secrets), §11 (M5 row), §12 (kill criteria and safety stops), §3.6, §3.7 and §3.10
(void price, the pool's two NAVs, the USDG probe and the Permit2 fallback); Overview §9 (agents and API), §10 (who
can use it) and §14 (copy rules).

## 1. Goal and scope

Backend §11 makes M5 one session: indexer, public API, schema, proof bundles, rate limits and geofence. Together
with the wallet-connected site it is too large for one session, so M5 is split:

- **M5a (this spec):** everything server-side.
  - `@closari/db` (`packages/db`): the Drizzle schema and SQL migrations for Postgres 16 with TimescaleDB.
  - `@closari/indexer` (`apps/indexer`): ingests every Closari event, keeps derived tables, builds settlement
    proof bundles, and runs the monitor that raises alerts.
  - `@closari/api` (`apps/api`): the public read, build and relay API (Hono, tRPC v11 and a REST mirror), the
    WebSocket stream, rate limits, anonymous API keys and the geofence.
  - `@closari/service` (`packages/service`): code shared by the keeper, the indexer and the API.
  - Additions to `@closari/core`: the geofence list, the offline proof verifier and a TypeScript reference of the
    settlement rules.
  - The data behind the public status page and the stats page (§8.9, §8.10).
  - Run files for Docker Compose and the shared host, and the install on the devnet.
- **M5b (next spec):** the wallet-connected site in `apps/site`. It consumes only the API in §8 and the browser-safe
  parts of `@closari/core`; §9 lists what it uses.

M6 (MCP) also consumes only the §8 API; §9 maps its nine tools to endpoints.

**No contract or interface changes.** No `I*.sol` file, market, factory, oracle, pool, router or staking code
changes. Two test-only additions are made to devnet tooling (D52): `MockUSDG` gains `authorizationState` and a
facet-removal switch, and the anvil harness and the devnet install place the canonical Permit2 code from the existing
test fixture. Neither is ever deployed to 4663.

**Keeper behaviour does not change.** Modules move into `@closari/service` unchanged (D3); the keeper's unit and
end-to-end suites must pass unmodified apart from import paths.

## 2. Decisions taken

> Superseded by the Chainlink settlement design (`2026-12-21-closari-chainlink-settlement-design.md`): D23 to D25, P2's `pythId` rule and P18.

Every row is a controller default. Where it overrides or reconciles a source, the last column says how.

| # | Topic | Decision | Reconciles | Basis |
|---|---|---|---|---|
| D1 | Scope | M5a: indexer, API, monitor, status and stats data. M5b: wallet site | Backend §11 M5 row split in two | controller default |
| D2 | Schema package | `@closari/db` holds the Drizzle schema and migrations, so `@closari/core` stays browser-safe for M5b | Backend §4 "schema in core" | controller default |
| D3 | Shared code | `@closari/service`: logger, alert sink, error text and revert decoding, env helpers, `connect`, contract discovery (moved from the keeper unchanged), plus the new adaptive log pager (§6.3). The keeper keeps its own fixed-chunk discovery in M5a | M4 spec §10 discovery bugs: fixed in the new pager; keeper adoption carried to §15 | controller default |
| D4 | Verifier and reference | Proof verifier and settlement reference in `@closari/core` (pure TypeScript, viem only), so M5b can verify in the browser | Backend §4 "settlement reference in core" | controller default |
| D5 | Queue and pub/sub | No Redis, no BullMQ. Postgres `LISTEN/NOTIFY` feeds the stream; rate limits are in-process token buckets in one API instance. Multi-instance scale-out is M8 | Backend §4 stack | controller default |
| D6 | Jobs table | `keeper_jobs` dropped (the M4 keeper is stateless). `settlement_attempts` becomes `settlement_actions`, derived from oracle events: mined actions only | Backend §5 support tables | controller default |
| D7 | Head tracking | HTTP polling of the head every `POLL_MS` (1,000); no WebSocket subscriptions | Backend §4.4 `watchContractEvent` | controller default |
| D8 | Start block | `START_BLOCK` is required on every chain, 31337 included; no default. The database records chain id, factory and start block, and the indexer refuses to run against a different set | M4 spec §10 (default 0 rescans) | controller default |
| D9 | `eth_getLogs` paging | Adaptive span: start 2,000 blocks, halve on range, limit, size or timeout errors down to 1 block, double after 4 clean pages up to 100,000; halve early when a page holds 9,000 or more logs. Never skips a block | Backend §1 RPC caps; M4 spec §10 (no shrink) | controller default |
| D10 | Log filters | Core contracts (factory, calendar, allow-list, oracle, pool, router, staking) by address. Market events by topic only, kept only for markets learned from `DayListed`; the market set is unbounded, so an address list cannot cover it | M4 spec §10 (no address filter) | controller default |
| D11 | Confirmations | `CONFIRMATIONS` default 0 on every chain: rows are written at head and the reconciler repairs reorgs | Backend §4.4 | controller default |
| D12 | Reorgs | Reconciler re-reads stored block hashes in the last `REORG_WINDOW` (64) blocks every tick; on a mismatch it deletes rows from the fork block, rewinds and re-ingests, and the stream sends `reorg`. A mismatch older than the window is a critical alert and ingestion stops until an operator resyncs | Backend §4.4 | controller default |
| D13 | Second RPC | Optional `RPC_URL_SECONDARY`; head gap above 20 blocks alerts | Backend §4.1 | controller default |
| D14 | Idempotency | Cursor row written in the same transaction as the rows; every event row unique on (tx hash, log index), with `ts` added on hypertables | none | controller default |
| D15 | Positions | Shares from `Trade`; claims from `Claimed` and `ClaimDeferred` (a claim never zeroes `shares`). Every 10 min the touched accounts are checked against `shares()` at the cursor block | none | controller default |
| D16 | Prices | One row per outcome per `Trade` in the `price_points` hypertable; a 1-minute continuous aggregate; coarser intervals bucket the 1-minute rows at query time | Backend §5 (array column) | controller default |
| D17 | P&L | Per account per market: paid, received, claimed and, once final, the result at final. Marks before final are labelled estimates. Analytics only, never used for payouts | Backend §4.4 | controller default |
| D18 | Pool data | `pool_events` (event rows) and a `pool_snapshots` hypertable (both NAVs and the ledger) read at each pool event's block and every 5 min. A historical read the RPC cannot serve leaves that snapshot empty and flagged | Backend §5 `pool_events` NOT NULL NAV columns vs public RPC state window | controller default |
| D19 | Fees and builders | `fee_distributions` from `Distributed`; `builder_accruals` from builder fees in `Trade` plus `Distributed`; claimed flags read from the router's `builderClaimed(builder, market)` on `BuilderClaimed` (that event names no market) | Backend §5 | controller default |
| D20 | LP payouts owed | `owedWithdrawal(receiver)` read from the pool, never summed from events; queue receivers read from `requests(id)` (`WithdrawProcessed` names no receiver) | M1 change log, M4 spec §10 | controller default |
| D21 | Market config | Read once per market with `config()` (immutable, I9), at any block | none | controller default |
| D22 | Tickers | From `contracts/config/assets.<chainId>.json` when present, else the token's `symbol()` | Asset struct has no ticker | controller default |
| D23 | Proof bundles | Per token-day from oracle events and the `submitClose`/`recordOpen` calldata (`getTransaction`). Calls made through another contract use `debug_traceTransaction` when the RPC offers it, else the bytes are marked unavailable | none | controller default |
| D24 | Proof verification | Three levels (§6.7): mock updates are decoded and matched; Pyth accumulator updates get Merkle proofs and a guardian quorum against a pinned guardian set. A real Hermes fixture test is written and skipped until a fixture exists. Level 3 is the same check the chain runs and nothing stronger: the quorum rule, data sources and guardian-set expiries are those of the on-chain Pyth receiver, measured per chain (amended 2026-12-20, Task 6 review) | No real Pyth fixture is committed (§14) | controller default |
| D25 | Settlement recompute | The core reference recomputes every final close and market outcome from its bundle; corporate-action and `oraclePaused` voids are taken from the chain, not recomputed | Backend §12 safety stop | controller default |
| D26 | Monitor | A module of the indexer process with the §7 checks. Day voids: warn above 10% over 7 days rolling, and the Backend §12 safety stop above 10% on 3 consecutive trading days | Controller 7-day rule vs Backend §12 3-day rule: both run | controller default |
| D27 | Alerts | `alerts` table plus the keeper's webhook pattern (one send per key per hour); a condition that clears marks the row resolved. `/v1/status` serves open and recent alerts | Backend §5 `alerts` | controller default |
| D28 | API stack | Bun, Hono, tRPC v11 at `/trpc` and a REST mirror at `/v1`, both from one procedure set with zod schemas | Backend §4.5 | controller default |
| D29 | Ports | API `127.0.0.1:18620`; Postgres published on `127.0.0.1:18632` | none | controller default |
| D30 | JSON | Envelope `{data, meta}`; integers wider than 32 bits are decimal strings; block numbers, log indexes and timestamps (unix seconds) are numbers; addresses EIP-55; bytes `0x` lowercase hex; enums as names | none | controller default |
| D31 | Pagination | Opaque cursor; `limit` default 50, max 500; `nextCursor` null at the end | none | controller default |
| D32 | History | `trade`, `1m`, `5m`, `15m`, `1h`, `1d`; at most 2,000 points per response | Backend §4.5 `interval=1m` | controller default |
| D33 | Quotes | `eth_call` of `quoteBuy`/`quoteSell`, `prices()` and `state()` at one pinned block, served with that block. "Price after" is computed off-chain from those prices and `b` and labelled as such | Backend §11 "API quotes equal on-chain quotes exactly" | controller default |
| D34 | Build | EIP-3009 typed data for `buyWithAuthorization`, or Permit2 witness typed data after the probe sees `FacetNotFound()` (`0x800ab12c`), plus calldata for a direct send. Gas limit = estimate × (1 + `GAS_MARGIN_BPS`), default 2,500, floor 2,000 | Backend §3.10; M4 spec §10 (estimates about 9% low) | controller default |
| D35 | USDG domain | USDG has no `eip712Domain()` or `version()`: the API derives the EIP-712 domain by matching `DOMAIN_SEPARATOR()` against `name()` with versions "1" and "2", or takes `USDG_EIP712_NAME`/`USDG_EIP712_VERSION`. No match: EIP-3009 mode is off and Permit2 or direct sends are offered | Backend §1 USDG row | controller default |
| D36 | USDG probe | `authorizationState(address,bytes32)` every 10 min in the API; result kept in `api_state` and shown in `/v1/status` | Backend §3.10 | controller default |
| D37 | Intents | `trades.build` stores the intent (`trade_intents`, kept until its deadline) and gives an `intentId`, so a client can relay by id and signature (M6) | Backend §4.6 | controller default |
| D38 | Relay | Enabled only with `RELAYER_PRIVATE_KEY`. Off-chain signature check, then simulation, then send. 20 relayed trades per account per UTC day; global caps per UTC day in trades and in gas; every relay recorded; kill switch by env, database flag and automatic pause. Devnet key: an anvil test key with no role | Backend §4.5, §7 T11 | controller default |
| D39 | Relay scope | Buys only. Sells pay `msg.sender` and are never relayed; deposits and claims are not relayed in M5a | Backend §3.10 | controller default |
| D40 | Errors | Typed code catalogue (§8.7); API copy passes the full Overview §14 list through a second check | Backend §10 item 8 | controller default |
| D41 | Geofence | Country from a trusted proxy header (name configurable); `GEOFENCE_MODE` = `off`, `header` or `strict`; one list in `@closari/core` (Overview §10 with the (U) entries); blocks new exposure only (trade build for buys, relay, pool deposit build) with HTTP 451 `GEO_BLOCKED`; reads and exits stay open; optional ASN header and block list. A mitigation, not a defence | Overview §10, Backend §4.5 | controller default |
| D42 | Trusted proxy | Client IP, country and ASN headers are read only from peers in `TRUSTED_PROXY_CIDRS` (default loopback); otherwise ignored | none | controller default |
| D43 | Rate limits | Token buckets per IP and per API key, tiered by staked $CLSR (§8.6); limits are an M8 scale-out item | Backend §4.5 | controller default |
| D44 | API keys | `cls_` + 43 base64url characters (32 random bytes); only the SHA-256 is stored; `POST /v1/keys`, at most 5 per IP per day; no email or identity | Backend §5 `api_keys` | controller default |
| D45 | Stake link | EIP-712 message binding the key hash to an account, verified by local recovery for EOAs and a gas-capped ERC-1271 call for contracts; ERC-6492/8010 wrapped signatures are refused (no undeployed account can hold a mature stake); tier from `matureOf` against `tiers()`; at most 3 keys per account; a link lasts 30 days (amended 2026-12-20 (Task 11 review)) | Backend §4.5 | controller default |
| D46 | Stream | `WS /v1/stream`; JSON messages `trade`, `prices`, `market`, `settlement`, `pool`, `reorg`, `heartbeat`, `error` (§8.5) | Backend §4.5 | controller default |
| D47 | Versioning | `/v1` changes are additive only; a breaking change opens `/v2` with at least 90 days of overlap; tRPC procedures follow the same rule; `meta.apiVersion` on every response | none | controller default |
| D48 | Database roles | `closari_indexer` writes chain tables; `closari_api` reads them and writes only its own tables | Backend §10 | controller default |
| D49 | Migrations | drizzle-kit SQL plus hand-written SQL for Timescale objects; the indexer applies them at start under a lock on `closari_migrations` (until 2026-12-23 an advisory lock, which every role could take); the API refuses to start on an older schema | none | controller default |
| D50 | CORS | `Access-Control-Allow-Origin: *`, no credentials, no cookies anywhere | none | controller default |
| D51 | Ops | Compose gains Postgres 16 + TimescaleDB (digest-pinned) and the two services; the shared host gets two systemd units and a loopback Postgres container with small memory and worker settings; the nginx `/api` location is documented, not installed by `deploy.sh`; the last plan task installs M5a on the devnet | Backend §10 containers | controller default |
| D52 | Devnet USDG and Permit2 | `MockUSDG` gains `authorizationState` and `setFacetRemoved(bool)` (both 3009 calls then revert `FacetNotFound()`); the e2e harness and the devnet install set Permit2's runtime code from `contracts/test/fixtures/permit2.runtime.hex` with `anvil_setCode` | Plain anvil has neither | controller default |
| D53 | Stats | Kill metrics by ET trading day from `LAUNCH_DATE`; before it is set, from the first indexed block, marked pre-launch | Backend §12 | controller default |
| D54 | CI | Service tests against a Postgres + TimescaleDB container; an anvil end-to-end on the keeper harness; root lint, typecheck and test scripts cover the new workspaces | Backend §10 item 9 (Redis dropped) | controller default |
| P1 | MockUSDG facet | `authorizationState` already existed (a public mapping); D52 adds `setFacetRemoved(bool)` and `FacetNotFound()`, and the getter becomes a function that reverts while removed | D52 | planning |
| P2 | Tickers on anvil | Config by token address, then `symbol()`, then on 31337 DeployLocal's `keccak256("local:<T>")` pythId rule, then `T` and 8 hex digits; a ticker held by another token falls through | D22 | planning |
| P3 | Discovery | `discoverContracts` unchanged for the keeper; `discoverAll` adds staking, USDG and CLSR; `PERMIT2` is read from the first market | D3 | planning |
| P4 | Reorg-safe state | Event rows are immutable; state tables are recomputed from them. Adds `market_skips`, `market_events`, `settlement_finals`, and `SessionSet`/`SkipSet`/`AssetSet` in `config_events`; RPC reads the state needs are stored on the event row | D12, §5.1 | planning |
| P5 | Arrays | `jsonb` arrays of decimal strings, not `numeric[]` | §5 | planning |
| P6 | Skips | `calendar_days.skipped` lists the skipped tokens (`SkipSet` is per token and day); `listings.skipped` holds the slots | §5.1 | planning |
| P7 | Test database | Postgres tests read `TEST_DATABASE_URL` only | §11 | planning |
| P8 | Versions | Hono 4.13.27, postgres.js 3.4.11, `@trpc/server` 11.37.2, `@hono/trpc-server` 0.4.2, zod 4.6.7, drizzle-orm 0.45.4, drizzle-kit 0.31.11; images by digest. Hono 5 and postgres.js 4 are an M8 move | §3 | planning |
| P9 | Dependency lock | `DEPENDENCIES.lock` gains `ts` and `images`, checked by `check-deps.ts` | §3 | planning |
| P10 | Migrations | drizzle-kit `0000_init` plus hand-written `0001_timescale`; our runner under a lock (D49); `SCHEMA_VERSION = 2`; the aggregate is created `WITH NO DATA` | D49 | planning |
| P11 | Roles | Created by ops; the migration grants conditionally; `closari_api` also writes `api_alerts` and `api_state` (until schema version 3: `alerts` and `service_state`) | D48 | planning |
| P12 | Launch date | `LAUNCH_DATE` is an indexer setting copied to `service_state`; `/v1/stats` reads it there | D53 | planning |
| P13 | Build simulation | The direct path from the owner; `TransferFromFailed()` means funds not checked and `FALLBACK_GAS`; the signed call is simulated at relay | D34, §8.4 | planning |
| P14 | tRPC errors | Nearest tRPC code, with `apiCode` and `httpStatus` in `error.data`; REST uses §8.7 exactly | §8.7 | planning |
| P15 | Stream `status` | Accepted; adds nothing in M5a (heartbeat and reorg reach every connection) | §8.5 | planning |
| P16 | Recompute | `GUARDIAN` voids are taken from the chain, like corporate-action and `oraclePaused` | D25 | planning |
| P17 | API copy check | The rest of Overview §14 over `apps/api/src/copy/` literals and `.describe()` texts | D40 | planning |
| P18 | Guardian sets | Pinned by a script from Pyth core on 4663 (`guardian-sets.json`): guardian set 1 (5 keys), the data source from `validDataSources()` (Pythnet, chain 26, emitter `0x5079…`) and the majority quorum measured on chain. The verifier uses the pinned `dataSources`; the script is re-run whenever Pyth rotates; level 3 on a real fixture is checked before M8 | D24 | planning |
| P19 | Keeper test exports | `./config`, `./mock`, `./anvil` and `placePermit2` | D3, D52 | planning |
| P20 | Alert rows | One row per key; a recurrence after resolution reopens it | D27 | planning |
| P21 | Keys and caps | A valid key spends the key's bucket; a relay `sent`, `mined`, `reverted` or `superseded` counts as used, one definition (`RELAY_COUNTED`) for the caps, `/v1/status` and `/v1/accounts` `relaysToday` | D43, D38 | planning |
| P22 | Settlement actions | `settleMarkets` gives one row per transaction; a final in the same transaction as a tier A submission adds none | D6 | planning |
| P23 | Services e2e | One trading day for two tokens; a tier B close and a tie-zone void forced with `MockSource.plan` | §12 | planning |
| P24 | Build deadline | Head time + 120 s, capped at `haltTs − 1` | §8.4 | planning |
| P25 | `pool.get` change fields | Each NAV-per-share change reads `{ before, now, changeBps }`: `before` replaces the plan's `then` (an object with a `then` field is mistaken for a promise). M9: `changeBps` and the pool return leave out USDG booked by `bookTransfer`, as if it had been a deposit at that moment: the later value counts for the part (value after the booking − amount) / value after the booking; null when that value was not read | §8.2 | planning |

## 3. Packages

| Package | Contents |
|---|---|
| `packages/service` → `@closari/service` | Moved from `apps/keeper/src` without behaviour change: `log.ts` (JSON lines), `alerts.ts` (sink with the hourly rate limit, plus an optional persistence hook), `errors.ts` helpers that do not depend on Hermes (`safeErrorText`, `revertName`, the error ABI union, `withErrors`), env parsing helpers from `config.ts`, `connect` and `discoverContracts` from `chain.ts` (the latter extended to read `staking`, the pool's `USDG` and a market's `PERMIT2`). New: `logs.ts`, the adaptive pager (§6.3). The keeper's `classify` keeps its Hermes branches in the keeper |
| `packages/db` → `@closari/db` | Drizzle schema (§5), custom column types (`bytea` ↔ address or hex, `numeric` ↔ bigint), migrations, a `migrate()` entry, typed queries shared by the indexer and the API, and the `NOTIFY` payload types |
| `apps/indexer` → `@closari/indexer` | The ingestion loop, event handlers, derived data, proof bundles, the monitor and the reconciler |
| `apps/api` → `@closari/api` | Hono app, tRPC router (its `AppRouter` type is exported for M5b as a type-only import), REST mirror, stream, rate limits, keys, geofence, build and relay |
| `packages/core` additions | `src/geo/` (the block list, §8.8), `src/proof/` (update decoders and the verifier, §6.7, with the pinned guardian sets as JSON), `src/settlement/` (the oracle rules in TypeScript: `PriceMath.to8`, token-terms conversion, confidence, divergence, tie zone, ABOVE/RANGE/UPDOWN winners), `src/units.ts` (share-price equivalent per Backend §3.11, display only) |

All new packages follow the monorepo: Bun 1.4.2, TypeScript 5.9.3 strict, viem 2.58.4, exact pins, biome. New
dependencies (Hono, `@hono/trpc-server`, `@trpc/server` v11, zod, drizzle-orm, drizzle-kit and the postgres.js
driver, which supports `LISTEN`) are pinned exactly in the plan and recorded in `DEPENDENCIES.lock`. `@closari/core`
gains no server dependency.

## 4. Contracts read

Everything is found from `FACTORY_ADDRESS`: `calendar`, `allowList`, `pool`, `oracle`, `router` and `staking` from
the factory; `pyth` from the oracle; `USDG` from the pool; `PERMIT2` from the first market seen. The CLSR token is
read from staking's `token()`.

Events ingested, all from the generated ABIs in `@closari/core`:

| Contract | Events |
|---|---|
| Calendar | `SessionSet` |
| Allow-list | `AssetSet` |
| Factory | `DayListed`, `MarketSkipped`, `ListingPaused`, `SkipSet`, `TemplateSet`, `ListingBountySet`, `FeesSet`, `GuardianVoided` |
| Market (topic filter, D10) | `Trade`, `Resolved`, `Voided`, `Claimed`, `ClaimDeferred`, `Swept` |
| Oracle | `CloseSubmitted`, `CrossCheck`, `DayFinal`, `OpenRecorded`, `OpenFinal`, `BountiesSet` |
| Pool | `Deposit`, `WithdrawInstant`, `WithdrawQueued`, `WithdrawProcessed`, `Allocated`, `Swept`, `WithdrawDeferred`, `WithdrawClaimed`, `TransferBooked` (M9), `LimitsSet` |
| Router | `Distributed`, `BountyFunded`, `BountyCredited`, `BuilderClaimed`, `TreasuryClaimed`, `TreasurySet`, `PayoutDeferred` |
| Staking | `Staked`, `Unstaked`, `TiersSet` |

Facts from the M1 change log that the handlers honour:

- `Config` carries `priorWad`, `baseFeeBps` and `rampMaxBps`; fee changes arrive as `FeesSet` and apply only to
  markets listed afterwards (snapshotted, I9).
- `claimable(account)` and `finalInfo()` are the authority for what an account can claim and the final outcome; the
  indexer stores them on `Resolved`/`Voided` and on claims, and the API reads `claimable` live.
- `pullFees` emits no event: fee pulls are read from the router's `Distributed` in the same transaction.
- A claim refused again re-emits `WithdrawDeferred` for an amount already owed, so `WithdrawDeferred` and
  `WithdrawClaimed` are not additive. The owed amount is read from `owedWithdrawal(receiver)` (D20).
- `MarketSkipped` reason 5 (UPDOWN not listed at or after the open) is stored with its label, like reasons 1 to 4.
- A `listDay` that would open nothing reverts `NoMarketsOpened`, so such a day has no `DayListed` and no rows. The
  calendar view shows it as "not listed", never as an error.
- `OpenFinal` closes the open for an UPDOWN market, including tier B and C opens finalised by `finalizeOpen`.

## 5. Database (`@closari/db`)

Postgres 16 with TimescaleDB. Addresses and hashes are `bytea`; token amounts, shares and WAD values are
`numeric(78,0)`; times are `timestamptz` from block timestamps. Every chain-derived row carries `block`,
`block_hash`, `tx` and `log_index` unless noted. Event tables have a unique key on (`tx`, `log_index`) (plus `ts` on
hypertables).

### 5.1 Chain tables (written by the indexer)

| Table | Contents |
|---|---|
| `indexer_meta` | One row: chain id, factory, start block, schema version, discovered addresses |
| `indexer_cursor` | One row per stream (`main`): last ingested block and its hash, updated in the ingest transaction |
| `block_hashes` | Number, hash, timestamp for every block that holds an ingested log and for each page's end block; pruned below `cursor − 10 × REORG_WINDOW` |
| `assets` | Backend §5 columns plus `ticker` source (config or `symbol()`), `vol_bps`, budgets, `asset_block` |
| `calendar_days` | Backend §5, plus `skip` (from `SkipSet`) and `listed` (from `DayListed`) |
| `listings` | Per (token, day): `ref_price8`, `multiplier`, `pyth_id`, `cl_feed`, `open_ts`, `close_ts` (from `dayInfo`, read once), and the skipped template slots with reasons |
| `markets` | Backend §5, plus `prior_wad[]`, `base_fee_bps`, `ramp_max_bps`, `settle_price8`, `swept`, `swept_to_pool`, `fees_pulled` |
| `trades` | Hypertable on `ts`: Backend §5 columns |
| `price_points` | Hypertable on `ts`: `market`, `outcome`, `price_wad`, `trade_tx`, `log_index`, `block` |
| `price_1m` | Continuous aggregate of `price_points`: open, high, low, close per (minute, market, outcome); refresh policy every minute over the last hour |
| `positions` | Backend §5 (`shares`, `fees_paid`, `net_paid` per market, owner, outcome) plus `last_block` and `checked_block` |
| `pnl` | Per (market, account): `paid` (buys gross + fee), `received` (sells gross − fee), `claimed`, `claim_status`, `result_at_final` (null before final) |
| `claims` | Backend §5 (`paid` / `deferred`), plus a history in `claim_events` |
| `settlements` | Backend §5 (one row per token, day, kind) plus `first_submit_ts`, `final_tx`, `final_kind` (`tierA`, `finalize`, `voidExpired`, `voidNoOpen`) |
| `settlement_submissions` | Every `CloseSubmitted` and `OpenRecorded`: tier, price, confidence, publish time, tx, and the decoded update bytes (§6.6) |
| `pyth_updates` | Backend §5, with `source` = `calldata` or `trace`, and `tx`; `fetched_at` is the ingest time |
| `cross_checks` | `CrossCheck` rows: round id, answer, `updated_at`, `fresh`, `diff_bps` |
| `settlement_actions` | Derived from oracle and factory events (D6): `listDay`, `recordOpen`, `finalizeOpen`, `voidNoOpen`, `submitClose`, `finalizeClose`, `voidExpired`, `settleMarkets`, with tx, sender and gas used from the receipt |
| `proof_bundles` | Per (token, day): the bundle JSON (§6.6), verification level and outcome, recompute outcome, `built_block` |
| `pool_events` | Every pool event: `kind`, `account`, `receiver`, `market`, `assets`, `shares`, `exit_fee`, request `id` |
| `pool_snapshots` | Hypertable on `ts`: `free_cash`, `reserved`, `nav_instant`, `nav_deposit`, `total_supply`, `queued_shares`, `owed_total`, `sum_worst`, `sum_best`, `traded_live`, `trigger` (`event` or `tick`), `read_block`, `missing` |
| `withdraw_requests` | Per queue id: owner, receiver, shares, `requested_at`, processed assets or deferred flag |
| `fee_distributions` | Backend §5 plus `builderless_to_pool` |
| `builder_accruals` | Backend §5: per (builder, market) `fees` (Σ builder fees), `amount` (5% of them, floored as the router does), `claimed` |
| `router_events` | Bounty funding and credits, treasury claims, deferred payouts |
| `staking_events` | `Staked`, `Unstaked`, `TiersSet` (amounts only; balances are read live) |
| `config_events` | `ListingPaused`, `TemplateSet`, `ListingBountySet`, `FeesSet`, `BountiesSet`, `LimitsSet`, `TreasurySet`, `GuardianVoided` |
| `alerts` | `key`, `code`, `severity` (`info`, `warn`, `critical`), `source` (`indexer`, `monitor`, `api`), `detail` JSON, `first_seen`, `last_seen`, `count`, `resolved_at` |
| `service_state` | Key-value, the indexer's: last reconcile, last monitor run, head per RPC. The API's USDG mode and relay pause flag are in `api_state`, its alerts in `api_alerts` |

Dropped from Backend §5: `keeper_jobs` (D6). Renamed: `settlement_attempts` → `settlement_actions` (D6).

### 5.2 API tables (written by the API)

| Table | Contents |
|---|---|
| `api_keys` | `key_hash` (SHA-256), `key_prefix` (first 8 characters, for support), `created_at`, `last_used_day`; no email, no IP |
| `api_key_links` | `key_hash`, `account`, `signature`, `issued_at`, `expires_at` |
| `trade_intents` | `intent_id` (the `TradeIntent` hash), the intent, mode, typed data, `expires_at` (the deadline); purged an hour after expiry |
| `relays` | `id`, `intent_id` (unique), `account`, `market`, `mode`, `utc_day`, `tx`, `status` (`sent`, `mined`, `reverted`, `dropped`), `gas_used`, `fee_wei`, `error_code`, `created_at` |

### 5.3 Timescale and footprint

- Hypertables: `trades`, `price_points` and `pool_snapshots`, each with 7-day chunks and compression after 30 days.
- No retention policy: history is public data.
- Background jobs are limited to what the aggregate and the compression need.
- The container sets `timescaledb.max_background_workers` and `max_worker_processes` explicitly, and turns off job
  execution logging, so the job history cannot grow unbounded.

## 6. Indexer

### 6.1 Loop

Each tick, every `POLL_MS`:

1. Read the head from `RPC_URL` (and from `RPC_URL_SECONDARY` when set); `target = head − CONFIRMATIONS`.
2. Reconcile (§6.4).
3. While `cursor < target`: fetch one page (§6.3), read the headers of the blocks that hold logs and of the page's
   end block (batched), and decode and sort the logs by (block, log index).
4. Do the RPC reads the handlers need (market configs, `dayInfo`, pool snapshot at the event block, queue requests,
   `builderClaimed`), then write every row and the new cursor in one database transaction. `NOTIFY closari` goes
   out in that transaction, so listeners see only committed rows.
5. Run the periodic jobs that are due: pool tick snapshot (5 min), position check (10 min), monitor (each tick for
   the cheap checks, 60 s for the invariant sweep), proof bundles for days that became final.

A failed page leaves the cursor where it was; the next tick retries it. A failed periodic job raises an alert after
three consecutive failures and never blocks ingestion.

### 6.2 Start-up

- `START_BLOCK` is required (D8). The first run writes `indexer_meta`; later runs compare chain id, factory and
  start block, and refuse to start on a difference. `bun run indexer -- --reset` drops the chain tables after a
  devnet redeploy.
- After the first catch-up, no `AssetSet` seen raises `noAssets` (critical); a `DayListed` for a token never seen
  in `AssetSet` raises `startBlockAfterAssets`. Both close the M4 "empty token list is silent" gap.
- Migrations run under the lock of D49 before ingestion starts.

### 6.3 Adaptive log pager (`@closari/service/logs`)

- Two `eth_getLogs` calls per page over the same range: core contracts by address with their event topics, and
  market events by topic only (D10). Market logs from unknown addresses are dropped.
- Span: starts at `LOG_SPAN_INITIAL` (2,000), max `LOG_SPAN_MAX` (100,000, the topic-filter cap of Backend §1).
- On an error that names a range, a result limit or a response size (JSON-RPC `-32005`, `-32602` with a range or
  limit message, HTTP 413), or on a timeout, the span halves and the page is retried at once.
- After 4 clean pages it doubles; a page with 9,000 or more logs halves the next span (the 10,000-log cap).
- At a span of 1 block, a persistent error raises `logsUnpageable` and retries with backoff. The pager never skips
  a block.
- Errors are logged with `safeErrorText` only: the RPC URL can hold a provider key.

### 6.4 Reorgs

- Every tick the reconciler re-reads the hashes of stored blocks within `REORG_WINDOW` (64) of the cursor, plus the
  cursor block.
- On a mismatch, the fork point is just after the newest stored block whose hash still matches. A reorg can add
  logs to a block that had none, which also changes every later hash, so rewinding to the last matching stored
  block is safe.
- One transaction deletes every chain row with `block ≥ fork` and rebuilds the derived rows of the affected
  markets, accounts and days from the remaining events: positions, P&L, claims, builder accruals and bundles. It
  sets the cursor to `fork − 1` and sends `NOTIFY` with `reorg`. The continuous aggregate picks up the deletes
  through Timescale's invalidation log.
- A mismatch at the oldest block in the window is treated as deeper than the window: `reorgBeyondWindow`
  (critical) is raised and ingestion stops until `--resync-from <block>` is run.
- On 4663 blocks are fast, so 64 blocks may be only seconds. `REORG_WINDOW` is configurable; the 4663 value is
  chosen from measured block times before M8 (§15).

### 6.5 Derived data

- **Markets.** On `DayListed`: read `dayInfo` and each market's `config()` (immutable, D21), and insert `markets`
  and `listings`. On `Resolved`/`Voided`: state, winner or reason, void prices, settle price. On the market's
  `Swept`: swept flag; the surplus sent to the pool comes from the pool's `Swept`.
- **Trades and prices.** One `trades` row and `n` `price_points` rows per `Trade`. A `Trade` whose block time is at
  or after the market's `haltTs` is stored and raises the I7 alert (§7).
- **Positions.** `shares += shares` on a buy, `−=` on a sell; `fees_paid += fee`; `net_paid` per Backend §5
  (analytics only).
  - Every 10 minutes the accounts touched since their last check are read with `shares(account, i)` at the cursor
    block.
  - A difference raises `positionMismatch` and rebuilds that (market, account) from events.
- **Claims.** `Claimed` sets `paid`; `ClaimDeferred` sets `deferred` and stays retryable. `claimable(account)` is
  not stored for open markets; the API reads it live.
- **P&L.** `paid = Σ buy (gross + fee)`, `received = Σ sell (gross − fee)`, `claimed = Σ Claimed`.
  - At final, `result_at_final = received + payout due − paid`. The payout due is the claimed amount, or
    `claimable` read once at final for unclaimed accounts.
  - The API labels marks before final as estimates.
- **Pool.** Each pool event is a `pool_events` row plus a snapshot read at that event's block (one batched call for
  the ledger fields). If the RPC cannot serve state that old (the public 4663 RPC keeps recent state only), the
  snapshot row is written with `missing = true` and the event row still counts. A tick snapshot at the head is taken
  every 5 minutes. Queue rows come from `WithdrawQueued` and `requests(id)`; owed LP payouts are read, never summed
  (D20).
- **Fees and builders.** `Distributed` fills `fee_distributions`. Per builder per market, `fees` is the sum of
  `Trade.fee` with that builder and `amount = floor(fees × 500 / 10,000)`, the router's formula. On
  `BuilderClaimed` the indexer reads `builderClaimed(builder, market)` for that builder's distributed markets and
  sets the flags.
- **Settlement actions.** One row per oracle or factory event that marks an action, with the receipt's sender and
  gas. Reverted attempts leave no log, so they are not here; the keeper's logs hold them.

### 6.6 Proof bundles

> Superseded by the Chainlink settlement design (`2026-12-21-closari-chainlink-settlement-design.md`): bundles are Chainlink round evidence (§11.4).

Built for a (token, day) when its close is final, and rebuilt after a reorg touching it. Sources:

- `DayListed` and `dayInfo`: `pythId`, `clFeed`, `openTs`, `closeTs`, `multiplierSnapshot`, `refPrice8`.
- `CloseSubmitted`, `CrossCheck`, `DayFinal`; for UPDOWN `OpenRecorded` and `OpenFinal`.
- The update bytes of every submission: `getTransaction(tx)`. When `to` is the oracle and the selector is
  `submitClose` or `recordOpen`, the input is decoded with the oracle ABI. When the call came through another
  contract, the indexer tries `debug_traceTransaction` with the call tracer and takes the inner call to the oracle.
  Without a trace the bundle records `bytes: "unavailable"` with the reason, and verification stops at level 0.
- Each submission's update is decoded and archived in `pyth_updates`.
- The markets of the day with their configs and final states.

Bundle JSON, served by `/v1/settlements/:ticker/:date`:

```
{ token, ticker, dayId, date, pythId, clFeed, multiplierSnapshot, refPrice8, openTs, closeTs,
  close: { final, tier, price8, conf8, publishTime, firstSubmitTs, dayVoid, finalKind, finalTx,
           submissions: [{ tx, block, sender, tier, price8, conf8, publishTime, updateFeeWei,
                           updateData: ["0x…"], decoded: { feedId, price, conf, expo, publishTime,
                           prevPublishTime }, source: "calldata"|"trace"|"unavailable" }] },
  crossCheck: { available, roundId, answer8, updatedAt, fresh, diffBps },
  open: { … same shape as close, UPDOWN only … } | null,
  markets: [{ address, kind, edges8, state, winner, voidReason, voidPricesWad, settlePrice8,
              recomputed: { state, winner, voidReason, matches } }],
  verification: { level, checks: { … }, verifier: "<core version>", verifiedAtBlock } }
```

### 6.7 Offline verification (`@closari/core/proof`)

> Superseded by the Chainlink settlement design (`2026-12-21-closari-chainlink-settlement-design.md`): verifier levels 0 to 3 are redefined (§11.5).

The verifier takes a bundle and a guardian-set file and needs no network. The checks by update format:

| Level | Update format | Checks |
|---|---|---|
| 0 | Bytes unavailable | Event fields only: the tier window from the event's publish time, and the outcome recomputed from the event prices; marked unverified |
| 1 | `MockPyth` encoding (devnet and tests: `abi.encode(PriceFeed, uint64 prevPublishTime)`) | Decode; feed id equals `pythId`; `price`, `conf`, `expo` and `publishTime` give the event's `price8` and `conf8` after `PriceMath.to8` and the token-terms conversion with `multiplierSnapshot`; the tier's window holds `publishTime` and `prevPublishTime` is before the window start (the Unique parse); outcome recomputed. No signature exists in this format, so none is checked |
| 2 | Pyth accumulator (`PNAU`, Wormhole Merkle) | Level 1 checks on the price message, plus: header magic and version; the VAA's emitter chain and address are one of the pinned data sources (Pyth's `validDataSources()` on 4663: Pythnet, chain 26, emitter `0x5079…`); the VAA payload root; the message's Merkle proof (keccak-160 with leaf and node prefixes) against that root |
| 3 | Accumulator with a known guardian set | Level 2, plus the VAA guardian signatures: each recovered address equals the pinned guardian at its index, indexes ascending and unique, and at least the quorum the on-chain Pyth receiver enforces (measured per chain: a majority, `floor(n/2) + 1`, on chain 1; see the amendment bullet below) of valid signatures over the double-keccak of the VAA body, from a set that had not expired at the message's publish time |

- Guardian sets are public addresses read once from the Wormhole contract that Pyth on 4663 uses
  (`getGuardianSet(index)`), committed as JSON in `packages/core/src/proof/guardian-sets.json` (written by `bun run --cwd packages/core guardians` with `RPC_4663`, run on a host that can reach chain 4663). Pinned on 2026-12-20: guardian set 1 (5 keys), the data sources and the
  majority quorum measured on 4663. The script is re-run whenever Pyth rotates its guardian set or data sources.
- A bundle whose VAA names an unknown guardian-set index stops at level 2 and says so.
- Level 3 is the same check the chain runs and nothing stronger: the signatures meet the quorum rule that the
  on-chain Pyth receiver enforces, measured per chain by `scripts/guardian-sets.ts` (Pyth's receiver on chain 1
  takes a majority, `floor(n/2) + 1`), against its pinned guardian set, which must not have expired before the
  message's publish time; the emitter is checked against that receiver's `validDataSources()` (amended 2026-12-20,
  Task 6 review).
- The settlement reference then recomputes the close (confidence void, divergence when the round is fresh,
  corporate-action and `oraclePaused` voids taken from `DayFinal`) and each market's outcome. For ABOVE and RANGE:
  a tie zone when any edge is within `conf8` of the price, else the edge count below the price. For UPDOWN: no
  final open means `NO_OPEN`; a close within the sum of both confidences of the open is a tie zone; otherwise up or
  down.
- **What the acceptance test proves offline:**
  - level 1 on the bundles of the end-to-end day;
  - level 3 on a synthetic accumulator update built in the test with throwaway guardian keys;
  - tampering with any byte, price, proof node, signature or guardian index fails the check that covers it.
- The test for a real Hermes update is written and skipped until a real accumulator fixture is committed. That
  needs a Hermes key, and it is the same gate as M3's fork fixtures before M8. Pyth update bytes are public data,
  so the fixture may be committed.

## 7. Monitor and alerts

The monitor runs inside the indexer process on its own timer and writes through the shared alert sink. Each alert
is a JSON log line at `error`, an `alerts` row (insert or bump `count`/`last_seen`), and, when `ALERT_WEBHOOK_URL`
is set, a POST at most once per key per hour (the keeper's pattern). A condition that is checked and found clear
sets `resolved_at`.

| Check | Rule | Severity |
|---|---|---|
| Late trade (I7) | A `Trade` with block time ≥ the market's `haltTs` | critical |
| Head gap | `RPC_URL` and `RPC_URL_SECONDARY` heads more than 20 blocks apart | warn |
| Indexer lag | Cursor more than `LAG_ALERT_BLOCKS` (default 300) behind the head for 2 minutes | warn |
| Day voids, rolling | Voided token-days above 10% of final token-days over the last 7 trading days | warn |
| Day voids, safety stop | Above 10% on 3 consecutive trading days (Backend §12) | critical |
| Void loss, safety stop | Pool loss on voided markets (`budget −` surplus to the pool, from the pool's `Swept`) above 25% of their budgets over any 5 trading days (Backend §12, T13) | critical |
| Pool solvency | `USDG.balanceOf(pool) ≥ freeCash + owedTotal`, and LP `balanceOf(pool) ≥ queuedShares` | critical |
| Pool reserve | `reserved` above 3,500 bps of `navInstant` (Backend §4.1) | warn |
| I1 (I1′) | For every trading market: `cash() ≥ liability()` | critical |
| I2 | Trading: `USDG.balanceOf(market) ≥ cash + feeEscrow`. Final: `≥ cash + feeEscrow − paidOut − surplus swept` (M3 form) | critical |
| Settlement recompute | A final close or market outcome that differs from the reference recompute of its bundle (Backend §12) | critical |
| Proof unverifiable | A bundle that stays at level 0 (bytes unavailable) | warn |
| Late settlement | No `DayFinal` by `closeTs + 30 min` for a listed day | warn |
| Position mismatch | §6.5 check found a difference | warn |
| Ingest health | `noAssets`, `startBlockAfterAssets`, `logsUnpageable`, `reorgBeyondWindow`, three failed ticks | critical or warn as named |
| API-side (raised by the API, in `api_alerts`) | USDG probe switched mode; relayer balance below `RELAY_MIN_BALANCE_WEI`; relay auto-paused | warn |

- The invariant checks read every market not yet swept at the head, in batches, every 60 seconds; markets traded
  in the last tick are checked at once.
- Alerts carry viem's short message or the error's name, never a full error message (M4 rule).
- Keeper alerts stay in the keeper's logs and webhook. The status page shows the conditions the indexer can see on
  chain (late settlement, no tier A, voids), not the keeper's internals.

## 8. API (`@closari/api`)

### 8.1 Conventions

- One procedure set; tRPC v11 at `/trpc`, REST at `/v1`. Responses: `{ "data": …, "meta": { "apiVersion": "1",
  "chainId", "indexedBlock", "headBlock" } }`. Errors: `{ "error": { "code", "message", "details"? } }` with the
  HTTP status from §8.7.
- Encoding (D30): `uint256`, `int256`, `int64` and other values wider than 32 bits are decimal strings in base units
  (USDG and shares 6 decimals, prices WAD, asset prices `price8`). Block numbers, log indexes, `dayId` and unix-second
  timestamps are numbers. Enums are names (`"ABOVE"`, `"TRADING"`, `"A"`, `"TIE_ZONE"`). Dates are ET trading dates
  `YYYY-MM-DD`.
- Pagination (D31): `?limit=&cursor=`; `{ data: [...], nextCursor }`. The cursor is opaque base64url of the last
  sort key.
- Every asset price also has a share-price equivalent (`token8 × 1e18 / multiplierSnapshot`), labelled display only
  (Backend §3.11).
- Every market response includes `haltTs` and the void rule in one sentence, so a client cannot miss that the
  settlement price is Closari's own definition (Overview §14).

### 8.2 Endpoints

| REST | tRPC | Response | Consumers |
|---|---|---|---|
| `GET /v1/calendar?from=&to=` | `calendar.range` | Sessions (on-chain and the core table), early closes, skip list, listing state | M5b, M6 |
| `GET /v1/markets?date=&ticker=&kind=&state=` | `markets.list` | Markets with edges, last prices, volume, state, `haltTs`, share-price equivalents | M5b, M6 |
| `GET /v1/markets/:address` | `markets.get` | Full config, live prices and state at the head, final info, the settlement rule in plain words | M5b, M6 |
| `GET /v1/markets/:address/quote?outcome=&shares=&side=&account=` | `markets.quote` | §8.3 | M5b, M6 |
| `GET /v1/markets/:address/history?interval=&from=&to=` | `markets.history` | Price series (D32) | M5b |
| `GET /v1/markets/:address/trades` | `markets.trades` | Paginated trades, newest first | M5b |
| `POST /v1/trades/build` | `trades.build` | §8.4 | M5b, M6 |
| `POST /v1/trades/relay` | `trades.relay` | §8.4 | M5b, M6 |
| `GET /v1/positions/:account` | `positions.get` | Open positions, claimable amounts (live `claimable`), deferred claims (Backend §4.5) | M5b, M6 |
| `GET /v1/accounts/:account` | `accounts.get` | Positions, claimable, P&L, staking (`matureOf`, `pendingOf`, `discountBps`, tier), CLSR-LP balance and its value at both NAVs, `owedWithdrawal`, queued requests, relays used today | M5b |
| `POST /v1/claims/build` | `claims.build` | `claim(account)` calldata per market with something claimable (anyone may send it) | M5b, M6 |
| `GET /v1/pool` | `pool.get` | Free cash, reserved, both NAVs, NAV per share at each, limits, queue (head, length, estimate), changes in NAV per share over 7 and 30 days and since start (never annualised). M8c: the pool return over 7 and 30 days between moments without an open traded market, the most the newest listed day can cost, the timelock's `minDelay()` (null when the read fails). M9: `funding`, the only address the pool takes deposits from (null when the read fails) and the sentence that says so Since 2026-12-24: `deposits` (status, cap, room, least amount, freeze, the budget of a day, what 100 USDG would be worth right after a deposit), `sharePrice`, `poolReturn.sinceLaunch`, `queue.minRequest` and `disclosure` | M5b |
| `POST /v1/pool/build` | `pool.build` | `withdrawInstant`, `requestWithdraw`, `claimWithdrawal`. M9 had no deposit. Since 2026-12-24 (users may deposit from the launch on): `deposit`, the plain one, with its exact approval, `minShares` from the exit value (the deposit may cost 1% at once, up to 3% with `maxEntryCostBps`) or from 99.9% of the shares now, whichever is more, the cost and the disclosure. An instant withdrawal without `minAssets` asks for 0.5% less than the pool pays now | M5b |
| `GET /v1/builders/:address` | `builders.get` | Accruals per market, claimable markets, `claimBuilder` calldata | M5b, M6 |
| `GET /v1/intents/:intentId` | `trades.intent` | A built or relayed intent: `stored`, `modeCurrent` (the signing mode is still the current one), `executed` (its nonce is used, by a trade or a cancellation, read at one pinned block; null when unknown, which includes an unused nonce at a block before the deadline once a relay has sent the order or the deadline has passed), `deadline` (null once purged) and its `relay` row (`relayId`, `txHash`, `status`, `errorCode`, `createdAt`) | M5b, M6 |
| `GET /v1/settlements/:ticker/:date` | `settlements.get` | Proof bundle with verification and per-market outcomes (§6.6) | M5b, M6 |
| `GET /v1/status` | `status.get` | §8.9 | M5b status page |
| `GET /v1/stats` | `stats.get` | §8.10 | M5b stats page |
| `GET /v1/geo` | `geo.get` | `{ country, blocked, mode, scope }` for the caller, from the trusted header | M5b |
| `POST /v1/keys` | `keys.create` | A new API key, shown once | M5b, M6 |
| `POST /v1/keys/link` | `keys.link` | Links a staking account (§8.6) | M5b |
| `WS /v1/stream` | subscription | §8.5 | M5b |

`:address`, `:account` and `:builder` take any address casing. `:date` also accepts a `dayId`.

### 8.3 Quotes (D33)

1. The head block number `N` is read (cached 250 ms).
2. At block `N`, in one batch: `quoteBuy` or `quoteSell(outcome, shares, account)`, `prices()`, `state()` and the
   account's `discountBps` (only when an account is given), with the cached config.
3. Response: `{ block: N, blockTs, side, outcome, shares, gross, fee, total, avgPriceWad, pricesWad,
   priceAfterWad, priceAfterSource: "offchain", discountBps, rampActive, haltTs }`.
   - `total` is `gross + fee` for a buy and `gross − fee` for a sell.
   - `avgPriceWad = gross × 1e18 / shares`.
   - `priceAfterWad` comes from the LMSR closed form on `pricesWad` and `bWad`. It is not a contract value; the
     floor on WAD prices keeps it within about `1e-12` of the post-trade `prices()`.
4. A market not trading, past `haltTs`, or an UPDOWN awaiting its open gives `MARKET_NOT_TRADING`, `MARKET_HALTED`
   or `AWAITING_OPEN`. A corporate-action stop is not visible to a quote, so the build simulation catches it
   (`CORPORATE_ACTION_STOP`).

`gross` and `fee` are the contract's own values at `N`, so equality with an on-chain quote at `N` holds by
construction. A trade sent outside the fee ramp with no trade in between costs exactly `total` (§12).

### 8.4 Build and relay

**Build** `POST /v1/trades/build`. Request:

- `market`, `owner`, `outcome`, `side` (`buy`/`sell`) and `shares`;
- optional `maxTotal` or `minNet`, else derived from the quote with `slippageBps` (default 50, max 500);
- optional `deadline` (default head time + 120 s, never after `haltTs`), `builder`, `salt` (default random) and
  `mode` (`auto`, `eip3009`, `permit2`, `direct`).

Steps:

1. Geofence for buys (§8.8).
2. Quote at the pinned block.
3. Build the intent `{market, owner, outcome, shares, maxTotal, deadline, builder, salt}` and its hash (the
   EIP-3009 nonce, Backend §3.10).
4. Pick the mode: with `auto`, EIP-3009 when the probe holds and the domain is known (D35), else Permit2, else
   direct.
5. Simulate the direct path from `owner` (balance and allowance permitting) or the signed path from the relayer
   address. A revert gives `SIMULATION_REVERTED` with the decoded error name (`Halted`, `CorporateActionVisible`,
   `AwaitingOpen`, `Slippage`, `PriceOutOfBounds` and so on).
6. Estimate gas and apply the margin (D34).
7. Store the intent (D37).

Response:

- `intentId`, `mode`, `intent`, the quote and its block;
- `typedData`: `ReceiveWithAuthorization {from: owner, to: market, value: maxTotal, validAfter: 0, validBefore:
  deadline, nonce: intentId}` under the USDG domain; or `PermitWitnessTransferFrom` with the witness type string read
  from the market's `WITNESS_TYPE_STRING`, spender = market and witness = the intent;
- `direct`: `{to, data, value: 0, gas}` for `buy` or `sell`, plus `approve` calldata when the USDG allowance to the
  market (direct) or to Permit2 (Permit2 mode) is short. Approvals are always sent by the user.

Sells give `direct` only (D39).

**Relay** `POST /v1/trades/relay`. Request: `{ intentId, signature }`, or a full `{ intent, mode, validAfter,
validBefore, signature, permit? }` for stateless clients. Steps, each failing with its code:

1. `RELAY_DISABLED` unless a relayer key is set, `RELAY_ENABLED` is not `false` and the database pause flag is off.
2. Geofence (§8.8).
3. Intent known and not expired; the mode still matches the probe (`USDG_MODE_CHANGED` otherwise, so the client
   rebuilds).
4. Signature recovers to `intent.owner` (EIP-3009 typed data or Permit2 witness).
5. Caps: `RELAY_ACCOUNT_CAP` at 20 relays for the owner in this UTC day (`RELAY_PER_ACCOUNT_DAY`); the UTC day ends
   after every regular close. `RELAY_GLOBAL_CAP` at `RELAY_DAILY_MAX` trades or `RELAY_DAILY_GAS_WEI` spent. Every
   mined relay counts, reverted ones too.
6. `eth_call` of `buyWithAuthorization` or `buyWithPermit2` from the relayer at the head block.
7. Send through one in-process sender: one transaction at a time, pending nonce, the gas margin, `MAX_FEE_GWEI`
   cap. The executor pattern and error classes are reused from the keeper.
8. Insert the `relays` row (unique `intent_id`, so a second relay of one intent gives `RELAY_DUPLICATE`); respond
   `{ relayId, txHash }`. The receipt is tracked; status shows in `GET /v1/accounts/:account`.

Kill switch and safety:

- `RELAY_ENABLED=false` in env; `bun run --cwd apps/api relay:pause` and `relay:resume` flip the database flag.
- Automatic pause when the relayer balance is below `RELAY_MIN_BALANCE_WEI`, with an alert.
- An account whose last 5 relays of the UTC day all reverted gets no more of them that day (`RELAY_ACCOUNT_CAP`). Reverts
  are counted for the account, so that one person cannot stop relaying for everybody. Five in a row over at least 3
  accounts are the alert `relayReverts`, and pause nothing.
- The relayer key holds ETH for gas only and has no role. It is never the keeper's key. On the devnet it is an anvil
  test key with no role.
- A relayer cannot change any trade field without breaking the signature (Backend §3.10), so relaying never takes
  custody.

**USDG probe** (D36): every 10 minutes, `authorizationState(probeAddress, 0x0)` on USDG.

- Success: `eip3009`. A revert with selector `0x800ab12c` (`FacetNotFound()`): `permit2`.
- Any other failure keeps the previous mode and raises `usdgProbeFailed`.
- A change of mode is an alert, and builds made under the old mode fail relay with `USDG_MODE_CHANGED`.

### 8.5 Stream (D46)

`WS /v1/stream` on the API port. The client sends `{"op":"subscribe","channels":[…]}` or `"unsubscribe"`. Channels:
`trades:<market>`, `prices:<market>`, `markets:<YYYY-MM-DD>`, `settlements`, `pool`, `status`. Server messages:

```
{"type":"trade","market","block","ts","tx","logIndex","owner","outcome","isBuy","shares","gross","fee",
 "builder","pricesWad"}
{"type":"prices","market","block","ts","pricesWad"}
{"type":"market","market","block","state","winner","voidReason","voidPricesWad"}
{"type":"settlement","token","ticker","dayId","kind":"close"|"open","tier","final","dayVoid","price8","block"}
{"type":"pool","block","freeCash","reserved","navInstant","navDeposit","totalSupply"}
{"type":"reorg","fromBlock"}
{"type":"heartbeat","indexedBlock","headBlock"}        every 15 s
{"type":"error","code","message","channel"?}
```

- The API holds one `LISTEN closari` connection; the indexer's `NOTIFY` payloads are these messages (each well
  under Postgres's 8,000-byte limit).
- After `reorg`, clients refetch from `fromBlock`. A slow client whose send buffer passes 1 MB is closed with
  `error` `STREAM_BACKPRESSURE`.
- Limits: 12 connections per IP, 12 per key, 40 per IP whatever the keys, 50 subscriptions per connection.
- An unknown channel draws one `error` (`BAD_REQUEST`, with `"channel"` naming it); the known channels of the same
  message still apply. The 50-subscription cap is all or nothing: a message that would pass it, or names more than
  50 channels, changes nothing and draws one `RATE_LIMITED`.

### 8.6 Rate limits, keys and stake links

Token buckets, refilled per second, keyed by client IP (from the trusted proxy, D42) and by API key when one is
sent as `Authorization: Bearer cls_…`. All keys of one tier on one IP also share one bucket of that tier's size, so more keys give a connection no more.

| Class | Per IP, no key | Key, tier 0 | Tier 1 | Tier 2 | Tier 3 |
|---|---|---|---|---|---|
| Reads (per minute; a quote costs 2) | 600 | 900 | 1,200 | 1,800 | 2,400 |
| Build (per minute) | 60 | 90 | 120 | 240 | 480 |
| Relay (per minute; daily caps in §8.4 apply on top) | 20 | 20 | 20 | 30 | 30 |

An open trading page costs about 46 reads a minute, and many people can share one address (an office, a mobile network). What
the RPC has to carry does not follow from these limits: the reads of the chain are shared by all callers. One head serves
everybody for half a second, each question is asked once per block, and up to 60 reads travel in one `eth_call`
(`apps/api/src/reads.ts`). `RPC_MAX_PER_SECOND` (20) bounds the requests: half for these reads, half for building trades. Under
load a request carries more and answers a little later. When the RPC gives nothing, the last head and the last answer to the same
quote go on for 10 seconds with their own block and time; a trade is always built on a new read. `bun run api:load` measures
it. The public RPC of chain 4663 publishes no limit. On 2026-12-23 it took 35 small requests a second for 10 seconds without a
refusal, and 60 reads in one `eth_call`, tried singly (`bun run api:rpc-limit`).

- **Keys.** `POST /v1/keys` (at most 5 per IP per UTC day) creates `cls_` + 32 random bytes in base64url. The key
  is shown once and only its SHA-256 is stored. Keys unused for 90 days are deleted.
- **Stake link.** `POST /v1/keys/link` with the key in the header and `{account, issuedAt, signature}`. The signature
  is EIP-712 over `ClosariApiKey(bytes32 keyHash,address account,uint64 issuedAt)` with the domain `{name: "Closari
  API", version: "1", chainId}`. It is verified by local recovery for EOAs (7702-delegated ones included) and a gas-capped
  (300,000) ERC-1271 `isValidSignature` call for contracts; ERC-6492/8010 wrapped signatures are refused (D45,
  amended 2026-12-20, Task 11 review).
  - `issuedAt` must be within 10 minutes of the API's clock. The link lasts 30 days.
  - One account links at most 3 keys (a 4th drops the oldest); a key links one account.
- **Tier.** The rate tier is the account's discount tier: `matureOf(account)` against `tiers()`, cached 10 minutes;
  unset thresholds give tier 0. The tier follows mature stake only, after the same 7-day warm-up as the fee
  discount, and splitting stake across accounts lowers each one's tier (Backend §3.9).
- The limits live in one process (D5). A second API instance needs a shared store; that is an M8 item.

### 8.7 Error catalogue

| Code | HTTP | Meaning |
|---|---|---|
| `BAD_REQUEST` | 400 | Schema validation failed; `details` names the field |
| `NOT_FOUND` | 404 | Unknown market, ticker, date, intent or settlement |
| `API_KEY_INVALID` | 401 | Unknown or deleted key |
| `STAKE_LINK_INVALID` | 400 | Bad signature, stale `issuedAt`, or account mismatch |
| `GEO_BLOCKED` | 451 | New exposure refused for the caller's jurisdiction |
| `RATE_LIMITED` | 429 | Bucket empty; `Retry-After` set |
| `MARKET_NOT_TRADING` / `MARKET_HALTED` / `AWAITING_OPEN` | 409 | Market state forbids the trade |
| `CORPORATE_ACTION_STOP` | 409 | The market's trading stop is in force |
| `SIMULATION_REVERTED` | 422 | The call would revert; `details.error` is the decoded contract error |
| `INTENT_EXPIRED` | 410 | Deadline passed |
| `USDG_MODE_CHANGED` | 409 | The signing mode changed since the build |
| `SIGNATURE_INVALID` | 400 | Signature does not recover to the intent owner |
| `RELAY_DISABLED` | 503 | No relayer, switched off, or paused |
| `RELAY_ACCOUNT_CAP` / `RELAY_CONNECTION_CAP` / `RELAY_GLOBAL_CAP` | 429 | Daily relay cap reached: of the account, of the internet connection over all accounts, of the relayer |
| `RELAY_ORDER_TOO_SMALL` | 422 | The buy costs less than `RELAY_MIN_GROSS` before its fee |
| `DEPOSITS_CLOSED` / `DEPOSITS_FROZEN` / `DEPOSIT_CAP_REACHED` / `DEPOSIT_PRICE_STRETCHED` | 409 | The pool takes no deposit now: closed, a traded market is open, no room under the cap, or it would cost more at once than its limit |
| `DEPOSIT_TOO_SMALL` / `WITHDRAW_REQUEST_TOO_SMALL` | 422 | Below `POOL_MIN_DEPOSIT`; worth less than the pool's `MIN_REQUEST` |
| `BODY_TOO_LARGE` | 413 | The request is above 64 KB |
| `RELAY_DUPLICATE` | 409 | The intent was already relayed |
| `RELAY_OWNER_CONTRACT` | 422 | The intent owner has code (a contract or a delegated account); its gas use cannot be bounded, so it is not relayed |
| `RELAY_GAS_LIMIT` | 422 | The gas estimate with its margin is above the relay ceiling (`RELAY_MAX_GAS`, 600,000) |
| `RELAY_FEE_CAP` | 503 | `MAX_FEE_GWEI` is below the current base fee; retry later |
| `STREAM_BACKPRESSURE` | (WS) | Client too slow |
| `UPSTREAM_RPC` | 502 | The chain could not be read |
| `INDEXER_BEHIND` | 503 | A read needs indexed data newer than the cursor (only when the request pins a block) |
| `INTERNAL` | 500 | Anything else; the message never holds an upstream error text |

Messages are short, fixed English strings in `apps/api/src/copy/`. `bun run checks` gains
`check-api-copy.ts`. It scans those files, plus every endpoint and field description, against the whole Overview
§14 list, including the words and phrases the code-wide check leaves out. One of those is a Solidity keyword, so the
code-wide check cannot hold it; user-facing API copy has no such constraint.

### 8.8 Geofence (D41)

- **Country.** Read from `GEOFENCE_COUNTRY_HEADER` (default `X-Closari-Country`, ISO 3166-1 alpha-2) and, when set,
  the region from `GEOFENCE_REGION_HEADER` (ISO 3166-2). Both are trusted only from `TRUSTED_PROXY_CIDRS`.
- **Proxy.** The proxy must overwrite these headers with its own values and never pass a client's. The documented
  nginx block (§10.3) does that.
- **Modes.** `off`: nothing blocked. `header`: block when the header names a listed country or region; a missing or
  empty header passes. `strict`: also block a missing or empty header.
- **Scope.** Blocked with 451 `GEO_BLOCKED`: `trades.build` for buys, `trades.relay`, and since 2026-12-24 `pool.build` for deposits.
  Reads, quotes, sells, claims, LP withdrawals and the stream stay open: a blocked user can always exit
  (Backend §3.7, claims never gated).
- **List.** `@closari/core/geo` exports `BLOCKED_COUNTRIES` and `BLOCKED_REGIONS` with a short reason per entry. It
  is Overview §10, (U) entries included:
  - United States and its territories: US, PR, GU, VI, AS, MP, UM;
  - Canada: CA;
  - United Kingdom with the Crown Dependencies and Gibraltar: GB, GG, JE, IM, GI;
  - EU and EEA: the 27 EU states, IS, LI, NO, and the EU outermost regions with their own codes (GF, GP, MQ, RE, YT,
    MF, AX);
  - Switzerland (CH, U) and the UAE (AE, U);
  - AU, SG, TH, TW, BR, AR, KR and UA;
  - sanctioned countries: CU, IR, KP and SY (comprehensive programmes), and RU, BY, VE, MM, AF, IQ, LB, LY, SO, SS,
    SD, YE, CF, CD and ML (country programmes), included to stay conservative;
  - regions UA-43, UA-40, UA-14 and UA-09 (Crimea, Sevastopol, Donetsk, Luhansk), listed even though UA is
    blocked, so the regions stay covered if that entry ever changes.

  The legal review of this list is a team item (§14).
- **ASN.** When `GEOFENCE_ASN_HEADER` is set, an ASN in `GEOFENCE_ASN_BLOCKLIST` (comma list, default empty) is
  treated like a blocked country. A geo or ASN database (a MaxMind licence) is a team item; until then the proxy
  sets the headers from whatever source the host has, and on the devnet the mode is `header` with no header, so
  nothing is blocked.
- **Plain statement.** This is a mitigation, not a defence. The contracts cannot be geofenced and anyone can call
  them directly (Overview §10). M5b shows the same result from `GET /v1/geo` and the same list.

### 8.9 Status data (`/v1/status`)

- Indexer: cursor, head per RPC, lag in blocks and seconds, last reconcile, last monitor run, schema version.
- Open alerts (code, severity, since, count), every one of them, and up to 200 alerts resolved in the last 7 days.
- Settlement for the last 5 trading days, per token: tier, final, day void, bundle verification level, whether the
  bundle verified (`verifyOk`), recompute match.
- USDG mode and last probe; relay state (`enabled`, `paused`, today's use against the caps); geofence mode.
- Build ids (git commit) of the indexer and the API.

### 8.10 Stats data (`/v1/stats`)

By ET trading day from `LAUNCH_DATE` (D53):

| Metric | Definition (Backend §12) |
|---|---|
| Unique trading wallets | Distinct `Trade.owner` since D; the D+14 threshold is 250 |
| Cumulative volume | Σ `Trade.gross`, buys and sells, since D; the D+30 threshold is 500,000 USDG |
| Active markets per day | Markets with ≥ 10 trades or ≥ 1,000 USDG gross on that day; 7-day average; the D+60 threshold is 15 |
| Safety stops | Day-void rate per day and the 3-day rule, void loss against budgets over 5 days, I1/I2/I7 alert counts, recompute mismatches |

Each threshold appears with its date and pass or miss once that date is reached. Before `LAUNCH_DATE` is set, the
response says `phase: "pre-launch"` and counts from the first indexed block.

## 9. What M5b and M6 consume

- **M5b (site):**
  - every §8.2 row marked M5b;
  - the tRPC `AppRouter` type;
  - from `@closari/core`: ABIs, calendar, `geo`, `proof` (to re-verify a bundle in the browser) and `units`.
  - Wallet actions the API does not build (stake, unstake, approvals) use the core ABIs directly.
- **M6 (MCP), tool by tool:**

| Tool | Endpoint |
|---|---|
| `closari_list_markets` | `GET /v1/markets` |
| `closari_get_market` | `GET /v1/markets/:address` |
| `closari_quote` | `GET /v1/markets/:address/quote` |
| `closari_build_trade` | `POST /v1/trades/build` (the `intentId` is the tool's intent id) |
| `closari_relay_signed_trade` | `POST /v1/trades/relay` with `{intentId, signature}` |
| `closari_get_positions` | `GET /v1/positions/:account` |
| `closari_get_settlement` | `GET /v1/settlements/:ticker/:date` |
| `closari_build_claim` | `POST /v1/claims/build` |
| `closari_get_calendar` | `GET /v1/calendar` |

## 10. Configuration and running

### 10.1 Indexer

| Variable | Meaning |
|---|---|
| `DATABASE_URL` | Indexer role connection string; env only |
| `RPC_URL`, `RPC_URL_SECONDARY` | Primary RPC; optional second for the head check |
| `FACTORY_ADDRESS`, `START_BLOCK` | Both required (D8) |
| `CONFIRMATIONS` (0), `REORG_WINDOW` (64), `POLL_MS` (1,000) | Head handling |
| `LOG_SPAN_INITIAL` (2,000), `LOG_SPAN_MAX` (100,000), `RPC_BATCH_SIZE` (100), `RPC_CONCURRENCY` (8) | Paging and batching |
| `LAUNCH_DATE` | Optional ISO date for §8.10 |
| `ALERT_WEBHOOK_URL`, `LAG_ALERT_BLOCKS` (300), `RESERVED_ALERT_BPS` (3,500) | Alerts |
| `ASSETS_CONFIG` | Optional path for D22; default `contracts/config/assets.<chainId>.json` |

### 10.2 API

| Variable | Meaning |
|---|---|
| `DATABASE_URL`, `RPC_URL`, `FACTORY_ADDRESS` | As above (API role) |
| `API_HOST` (127.0.0.1), `API_PORT` (18620), `TRUSTED_PROXY_CIDRS` (127.0.0.1/32,::1/128) | Listener |
| `GEOFENCE_MODE` (`header`; on chain 4663 the API starts only with `strict`), `GEOFENCE_COUNTRY_HEADER`, `GEOFENCE_REGION_HEADER`, `GEOFENCE_ASN_HEADER`, `GEOFENCE_ASN_BLOCKLIST` | §8.8 |
| `GAS_MARGIN_BPS` (2,500; values below 2,000 are refused); 80,000 gas are added on top, for the trade that opens the void window at 8:30 ET | D34 |
| `USDG_EIP712_NAME`, `USDG_EIP712_VERSION` | D35 override |
| `RELAYER_PRIVATE_KEY`, `RELAY_ENABLED` (true), `RELAY_PER_ACCOUNT_DAY` (20), `RELAY_PER_CONNECTION_DAY` (100, counted in memory: no address is stored), `RELAY_MIN_GROSS` (1000000, 1 USDG), `POOL_MIN_DEPOSIT` (12000000, 12 USDG), `RELAY_DAILY_MAX` (500), `RELAY_DAILY_GAS_WEI`, `RELAY_MIN_BALANCE_WEI`, `MAX_FEE_GWEI` | §8.4; the key lives only in env |
| `ALERT_WEBHOOK_URL` | API-side alerts |

Secrets (`DATABASE_URL` passwords, the relayer key, the webhook URL) come only from env files outside the
repository, mode 600, and never reach a log line (Backend §10).

### 10.3 Ops

- **Docker Compose** (`infra/docker-compose.yml`): `postgres` (TimescaleDB on Postgres 16, image pinned by digest,
  volume, no published port), `indexer` and `api` (Bun image pinned by digest, built from the repository), and a
  Caddy route `/api/*` to `api:18620`. Inside Compose the API listens on `0.0.0.0` and `TRUSTED_PROXY_CIDRS` names
  the Compose network, so only Caddy's headers are trusted. The commented Redis stub is removed.
- **Shared host** (`infra/shared-host/`):
  - `closari-postgres` is a `docker run` of the same pinned image, published on `127.0.0.1:18632` only. It gets a
    512 MB memory limit, `shared_buffers=128MB`, `work_mem=4MB`, `max_connections=30`, and explicit worker limits
    (`max_worker_processes=8`, `timescaledb.max_background_workers=2`). Its data lives under the deploy base
    directory.
  - `closari-indexer.service` and `closari-api.service` follow the keeper unit: `Restart=always`, an
    `EnvironmentFile=` outside the repository, and `ProtectSystem=strict`. The units add `MemoryMax=384M` each.
  - `indexer.env.example` and `api.env.example` hold placeholders only.
  - `deploy.sh` gains an opt-in `WITH_M5A=1` step that starts the Postgres container, creates the two roles with
    random passwords written into the env files (mode 600), and applies migrations. It never touches other
    containers or vhosts.
- **nginx.** `infra/shared-host/nginx-closari-api.conf` documents the block to add by hand to the site's vhost:
  `location /api/ { proxy_pass http://127.0.0.1:18620/; }`, with the WebSocket upgrade headers for
  `/api/v1/stream`, `proxy_set_header X-Real-IP $remote_addr`, the country header overwritten with the proxy's own
  value (empty when the host has no geo source), and request size and timeout limits. `deploy.sh` does not install
  it.
- **Devnet.** The last plan task installs M5a on the devnet:
  - Postgres;
  - the indexer with `START_BLOCK` set to the devnet deployment block from the deploy log;
  - the API with `GEOFENCE_MODE=header` and the relayer on an anvil test key with no role (not the keeper's);
  - Permit2 code placed (D52);
  - the nginx location added.

  The devnet's public URLs are recorded only in the private notes.
- **Runbook.** `infra/README.md` gains "Indexer and API": install, reset after `REDEPLOY=1` (`--reset`), relay
  pause and resume, and reading alerts.

## 11. Root scripts

- `lint`: adds `apps/indexer apps/api packages/db packages/service`.
- `typecheck`: adds the four workspaces.
- `test:ts`: adds their unit tests.
- New: `indexer` (`bun run apps/indexer/src/main.ts`), `api` (`bun run apps/api/src/main.ts`), `db:migrate`,
  `services:test` (Postgres-backed tests, needs `TEST_DATABASE_URL`) and `services:e2e`.

## 12. Tests (M5a acceptance)

| Area | Tests |
|---|---|
| Pager (unit) | Halves on each listed error shape and on timeouts, grows after clean pages, halves early near 10,000 logs, never skips a block, gives `logsUnpageable` at span 1, never logs the RPC URL |
| Handlers (Postgres) | Every event in §4 into its rows; idempotent replay of a page (no duplicates); spoofed market events from unknown addresses dropped; `NoMarketsOpened` day absent; skip reason 5 labelled |
| Event replay (Backend §11) | Rows match a reference built from the same logs, and a second indexer started from `START_BLOCK` on the same chain ends with identical tables |
| Reorg | anvil `evm_snapshot`, trades indexed, `evm_revert`, different trades mined to the same height and beyond: the reconciler finds the fork, deletes and re-ingests; positions, prices, P&L and bundles equal a fresh index; the stream sends `reorg`; a mismatch older than the window stops ingestion with `reorgBeyondWindow` |
| Start-up | Missing `START_BLOCK` refuses to start; a different chain, factory or start block refuses; no `AssetSet` raises `noAssets`; `startBlockAfterAssets` |
| Derived data | Positions equal `shares()` for every (account, outcome) after the end-to-end day; P&L at final equals claims; `owedWithdrawal` read, not summed, across a refused-then-paid LP payout; builder accruals equal `claimBuilder` payouts; pool snapshots equal `navInstant`/`navDeposit` at their blocks; a missing historical read is flagged, not fatal |
| Proof bundles (offline) | Level 1 on the end-to-end day's bundles; level 3 on the synthetic accumulator; each tamper case fails its named check; recompute matches every market of the day, including a tie-zone void and a tier B close; the real-fixture test skips without a fixture |
| Monitor | Each §7 check fires on a constructed state and resolves when it clears: a synthetic `Trade` log with a block time at `haltTs` fed to the handler (the contract refuses such a trade, so the log is built by the test), head gap with a stub second RPC, void rates for 7 days and 3 days, void-loss stop, pool solvency with a stub balance, I1/I2 against a stub market, recompute mismatch on an altered bundle; webhook once per key per hour |
| Quote equality (Backend §11) | For random outcomes, sizes, sides and accounts (with and without a staking discount), `markets.quote` equals `quoteBuy`/`quoteSell` read directly at the response's block; a buy sent next, outside the ramp, costs exactly `total`; `priceAfterWad` is within `1e-12` of `prices()` after that trade |
| Build and relay | EIP-3009 build signed by a test key and relayed: the position goes to the owner; Permit2 path after `setFacetRemoved(true)` and the next probe; `USDG_MODE_CHANGED` for an old build; the domain match (D35) and its override; gas limit ≥ estimate × 1.2; per-account cap at 20 and the 21st refused; global caps; `RELAY_DUPLICATE`; pause flag and automatic pause; relay disabled without a key; sell builds give direct calldata only |
| Geofence | Each mode with and without the header; listed country, region and ASN; header from an untrusted peer ignored; scope (buy build, relay and deposit build refused; reads, sells, claims and withdrawals open); 451 body; `GET /v1/geo` |
| Rate limits and keys | Buckets per IP and per key; quote cost 2; key creation cap; stake link with an EOA and an ERC-1271 test account; tiers from staked amounts on anvil; a 4th link drops the oldest; expired links fall back to tier 0 |
| Stream | Subscribe, receive a `trade` within one tick of the indexer commit, `reorg`, heartbeat, backpressure close, connection limits |
| API contract | tRPC and REST give identical bodies for every endpoint; JSON encoding rules (D30); pagination; `check-api-copy.ts` passes |
| End to end (anvil) | Reuses the keeper harness (`apps/keeper/test/e2e/anvil.ts`): `DeployLocal`, Permit2 code placed, a keeper-driven day with trades (one with a builder, one relayed through the API), an LP deposit and a queued withdrawal, opens, closes, settlement, distribution, sweeps and claims; then the indexer replays from `START_BLOCK` and the test asserts the database: markets and states, trades and price points, positions against `shares()`, claims, settlements and bundles (level 1, recompute matches), pool snapshots, fee distributions, builder accruals, no open critical alerts |

## 13. CI

- The `ci` job runs lint, typecheck and unit tests over the new workspaces (no database needed for unit tests).
- A new `services` job runs `services:test` and `services:e2e` against a Postgres 16 + TimescaleDB service
  container, with Foundry v1.8.1 for anvil and `forge build`. The image is pinned by digest and the actions by
  commit SHA, as in the existing jobs.
- `bun run checks` includes `check-api-copy.ts`.

## 14. Risks and open team items

- **No real Pyth fixture.** The repository has only MockPyth-encoded updates. M3's real-update fork tests read
  bytes from env vars and skip without a Hermes key. Level 2 and 3 verification is therefore proven on a synthetic
  accumulator until a real update is committed, and the real-fixture test is a release gate before M8, with the
  M3 gate.
- **Hermes key.** Needed for the real fixture and for third-party settlers (Backend §13 item 1).
- **Domains.** The API host name (Backend §4.5 marks it unregistered) and the devnet's public path are deploy
  choices. The repository uses placeholders only.
- **MaxMind or other geo/ASN source.** Licence, data and update process are a team item. Until then the geofence
  depends on whatever the proxy host provides; on the shared devnet host that is nothing.
- **Legal review of the block list.** The sanctions part (§8.8) is a conservative reading, to be confirmed.
- **Relayer funding and caps.** The ETH budget, `RELAY_DAILY_MAX` and `RELAY_DAILY_GAS_WEI` for 4663, and who tops
  up the relayer. The treasury share funds operations (Overview §8).
- **Pool seed** sets budgets and so every stats threshold's meaning (Backend §13 item 10).
- **Staking tier thresholds** set both the fee discount and the API rate tiers (Backend §13 item 11).
- **`LAUNCH_DATE` (D)** is fixed in writing at the go decision (Backend §12).
- **Archive and second RPC on 4663.** Historical pool snapshots need archive state; the head-gap check needs a
  second provider.
- **Single API instance.** Rate limits and the relay sender are in-process; horizontal scale needs a shared store
  (M8).
- **Fast blocks on 4663.** A 64-block reorg window may be seconds long; measure and set `REORG_WINDOW` before M8.
- **Shared-host memory.** About 3 GB is free. The Postgres limit (512 MB) and the two units (384 MB each) keep
  M5a near 1.3 GB at most. TimescaleDB worker settings are explicit so the new database cannot starve the host's
  scheduler slots.

## 15. Out of scope

- **M5b:** the wallet-connected site, its status and stats pages, and wallet flows.
- **M6:** the MCP server; it wraps §9's endpoints.
- **M8:**
  - Redis or another shared store;
  - multiple API instances and shared rate limits;
  - a separate relayer service;
  - the 4663 `REORG_WINDOW` measurement;
  - the keeper's switch to the shared pager, which also fixes the M4 §10 discovery items there: `START_BLOCK`
    default, chunk shrinking, address filters and the empty-token alert;
  - mainnet deployment and the external review.
- **Team items:** §14's domains, Hermes key, MaxMind licence, legal review, relayer funding, pool seed, tiers and
  `LAUNCH_DATE`.
- **Not built in M5a:**
  - the calendar and corporate-action service (`@closari/calendar`);
  - fetching Pyth updates from Hermes into `pyth_updates` (M5a archives what was submitted on chain);
  - relaying deposits or claims;
  - replacing the keeper's discovery with the indexer;
  - any contract change.

## 16. Definition of done

1. `@closari/db`, `@closari/service`, `@closari/indexer` and `@closari/api` exist, and the `@closari/core`
   additions (geo, proof, settlement, units) are in place.
2. The keeper's suites pass unchanged after the move to `@closari/service`.
3. The §12 tests are green locally and in CI (`ci` and `services` jobs); `bun run checks` passes.
4. The compose file, the shared-host units, the env examples, the nginx block and the runbook exist; no secret,
   host, address or domain other than a placeholder is committed.
5. M5a is installed on the devnet (§10.3), and `/v1/status` there shows the indexer at the head with no critical
   alert.
6. The README roadmap shows M5a built and M5b next; the M1 spec's change log records that no interface changed in
   M5a.
7. The merge into `main` is put to the user.
