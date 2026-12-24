# Release-strength runs

The `release` workflow (`.github/workflows/release.yml`, started by hand) runs every invariant suite at 50,000 runs × depth 200, split into shards whose runs add up to 50,000, each with its own seed; every fuzz test at 100,000 runs; and the ffi differential fuzz at 10,000 runs (M8 spec D5). It runs on the review commit and again on the deploy commit. A failure stops the release; its shrunk counterexample becomes a unit test before the fix.

To record a run, download the run's `release-runs` artefact and paste its rows and totals here, newest run on top. Re-run any shard with the same seed: `bun run scripts/release/run-suite.ts --name <job> --seed <seed>`.

## 2026-12-24, deploy, run 51473773477

Every job passed on commit b5f02c310c.

| Date | Label | Commit | Suite | Shard | Runs × depth | Seed | Wall time | Result |
|---|---|---|---|---|---|---|---|---|
| 2026-12-24 | deploy | b5f02c310c | test/ffi/LMSRReference.t.sol | 1/1 | 10,000 × - | `0x585bf07419476d6d70ca0d9e06d53154` | 12 min 13 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/ffi/PriorReference.t.sol | 1/1 | 10,000 × - | `0x54cda8576d5bdc148fc4b7d5959d0f95` | 8 min 03 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/ClsrStaking.t.sol | 1/1 | 100,000 × - | `0x2ef6a001fbd308de0f1afbe44db0ad41` | 55 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/ExchangeCalendar.t.sol | 1/1 | 100,000 × - | `0x0b75ce279d8bf9278d07dbae6b691c27` | 11 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/FeeRouter.t.sol | 1/1 | 100,000 × - | `0xe13f3405e713ca5b41610e71eaa69c70` | 24 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/HousePool.t.sol | 1/1 | 100,000 × - | `0xbddf29eadc68958a1d07eeb5f356e0d8` | 29 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/LMSRMarket.t.sol | 1/1 | 100,000 × - | `0x0adc0f601c5e1d67292fa85184021856` | 8 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/LMSRMarketProps.t.sol | 1/1 | 100,000 × - | `0xb2448b15643acdece26da998d0cd5f27` | 2 min 36 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/LMSRMarketSettle.t.sol | 1/1 | 100,000 × - | `0xfe69a9c891865e2b7e27036e384aca52` | 52 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/LMSRMarketSigned.t.sol | 1/1 | 100,000 × - | `0x74984fd390996f432fa1b39f1eb42669` | 13 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/LMSRMarketVoidProps.t.sol | 1/1 | 100,000 × - | `0xfc67252f251c1be53d4d1b2705e630b6` | 39 min 50 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/LMSRMath.t.sol | 1/1 | 100,000 × - | `0x90807e5c1de6a4c7ed3cb8ba62c7d7e1` | 8 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/MarketFactoryListDay.t.sol | 1/1 | 100,000 × - | `0x5066f4479ce3419f9ef884868b525d86` | 1 min 08 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/MarketSettlement.t.sol | 1/1 | 100,000 × - | `0x53ce60487c213dddd5df697d8421a4d8` | 11 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/PriorMath.t.sol | 1/1 | 100,000 × - | `0xf5d248426431c415ad84c0f3fcdcbae9` | 13 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/SettlementOracleProps.t.sol | 1/1 | 100,000 × - | `0x5f62218d7bbaa5b626c4ca4a96b61093` | 9 min 22 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/StrikeMath.t.sol | 1/1 | 100,000 × - | `0x65f37facdbfa0f5010a91885edb673a7` | 8 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/LMSRMarketInvariant.t.sol | 1/5 | 10,000 × 200 | `0xbd19664caabb66bfaa390e728aac98f0` | 16 min 12 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/LMSRMarketInvariant.t.sol | 2/5 | 10,000 × 200 | `0x9f1be0df4bada0063c0b7e6bd00eb0a8` | 28 min 17 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/LMSRMarketInvariant.t.sol | 3/5 | 10,000 × 200 | `0x830b00e19de356878c85e0dfb0b76a29` | 28 min 16 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/LMSRMarketInvariant.t.sol | 4/5 | 10,000 × 200 | `0xae9bdc632e0bcda23ee42d02c9c83b39` | 18 min 16 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/LMSRMarketInvariant.t.sol | 5/5 | 10,000 × 200 | `0x30d1c4165cadd4dfaf7cd651afa4d60d` | 26 min 14 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/PoolInvariant.t.sol | 1/10 | 5,000 × 200 | `0x37b069c69f5aa7db6ca20f22d945dd8b` | 17 min 46 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/PoolInvariant.t.sol | 2/10 | 5,000 × 200 | `0x5fb9373d36ceebbcce45e5b338e18bb5` | 17 min 50 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/PoolInvariant.t.sol | 3/10 | 5,000 × 200 | `0xb1aff587a82cdff94e2f73639a5cab52` | 36 min 18 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/PoolInvariant.t.sol | 4/10 | 5,000 × 200 | `0xef82189c58f15879a853bf37ed4fd767` | 31 min 45 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/PoolInvariant.t.sol | 5/10 | 5,000 × 200 | `0xcfcd9711d270a0452c2c66954f88f16f` | 19 min 59 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/PoolInvariant.t.sol | 6/10 | 5,000 × 200 | `0x9b579e3ef38bd98ddecd31505c80cb67` | 19 min 06 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/PoolInvariant.t.sol | 7/10 | 5,000 × 200 | `0xcd68b544c2ef683c404cff60eea96ba6` | 31 min 28 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/PoolInvariant.t.sol | 8/10 | 5,000 × 200 | `0x4453b13844308d4fe51f902e821e1000` | 18 min 46 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/PoolInvariant.t.sol | 9/10 | 5,000 × 200 | `0x763fee6b94f7dd6520327fa469e8c0a9` | 19 min 54 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/PoolInvariant.t.sol | 10/10 | 5,000 × 200 | `0x683bcab0e7dbbc7ec7caba797f51eee0` | 18 min 17 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/SettlementOracleInvariant.t.sol | 1/5 | 10,000 × 200 | `0x501df4c66dec4d709305777a2e97f681` | 7 min 55 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/SettlementOracleInvariant.t.sol | 2/5 | 10,000 × 200 | `0x15663adc2d1c112d25e9f8284dc73910` | 5 min 13 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/SettlementOracleInvariant.t.sol | 3/5 | 10,000 × 200 | `0x3689207ad83d6d5c61f181890eedbf67` | 8 min 32 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/SettlementOracleInvariant.t.sol | 4/5 | 10,000 × 200 | `0x363373b9ca073c8ea80b48e8b5c4c78d` | 9 min 51 s | pass |
| 2026-12-24 | deploy | b5f02c310c | test/SettlementOracleInvariant.t.sol | 5/5 | 10,000 × 200 | `0x76035bbbd668e6a99536d3349cfdaebe` | 5 min 14 s | pass |

- test/ClsrStaking.t.sol (fuzz): 100,000 runs in 1 jobs, all pass
- test/ExchangeCalendar.t.sol (fuzz): 100,000 runs in 1 jobs, all pass
- test/FeeRouter.t.sol (fuzz): 100,000 runs in 1 jobs, all pass
- test/HousePool.t.sol (fuzz): 100,000 runs in 1 jobs, all pass
- test/LMSRMarket.t.sol (fuzz): 100,000 runs in 1 jobs, all pass
- test/LMSRMarketInvariant.t.sol (invariant): 50,000 runs × 200 in 5 jobs, all pass
- test/LMSRMarketProps.t.sol (fuzz): 100,000 runs in 1 jobs, all pass
- test/LMSRMarketSettle.t.sol (fuzz): 100,000 runs in 1 jobs, all pass
- test/LMSRMarketSigned.t.sol (fuzz): 100,000 runs in 1 jobs, all pass
- test/LMSRMarketVoidProps.t.sol (fuzz): 100,000 runs in 1 jobs, all pass
- test/LMSRMath.t.sol (fuzz): 100,000 runs in 1 jobs, all pass
- test/MarketFactoryListDay.t.sol (fuzz): 100,000 runs in 1 jobs, all pass
- test/MarketSettlement.t.sol (fuzz): 100,000 runs in 1 jobs, all pass
- test/PoolInvariant.t.sol (invariant): 50,000 runs × 200 in 10 jobs, all pass
- test/PriorMath.t.sol (fuzz): 100,000 runs in 1 jobs, all pass
- test/SettlementOracleInvariant.t.sol (invariant): 50,000 runs × 200 in 5 jobs, all pass
- test/SettlementOracleProps.t.sol (fuzz): 100,000 runs in 1 jobs, all pass
- test/StrikeMath.t.sol (fuzz): 100,000 runs in 1 jobs, all pass
- test/ffi/LMSRReference.t.sol (ffi): 10,000 runs in 1 jobs, all pass
- test/ffi/PriorReference.t.sol (ffi): 10,000 runs in 1 jobs, all pass
