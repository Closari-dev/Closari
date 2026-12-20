import {
  clsrStakingAbi,
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  marketFactoryAbi,
  settlementOracleAbi,
  stockTokenAllowListAbi,
} from "@closari/core";
import { refreshPrice1m } from "@closari/db";
import type { TestDb } from "@closari/db/testing";
import {
  type Abi,
  type Address,
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  type Log,
  toBytes,
} from "viem";
import type { IndexerCtx } from "../../src/context.ts";
import { installDerived } from "../../src/derived/install.ts";
import { ingestPage } from "../../src/ingest.ts";
import { bundleJob } from "../../src/proofs/job.ts";
import { CONTRACTS as C, testCtx } from "./ctx.ts";
import { A, fakeLog, T0, txOf } from "./logs.ts";
import { stubReader } from "./reader.ts";

const E6 = 1_000_000n;
const E18 = 10n ** 18n;
const D = 20782; // Wed 2026-11-25
const OPEN = 1_795_617_000; // 09:30 ET
const CLOSE = 1_795_640_400; // 16:00 ET

export const SCENARIO = {
  c: C,
  day: D,
  open: OPEN,
  close: CLOSE,
  token: A(0x7001),
  token2: A(0x7002),
  m0: A(0xa000), // ABOVE 188.00
  m2: A(0xa002), // RANGE 185.00 / 190.00
  m3: A(0xa003), // UPDOWN
  unknownMarket: A(0xa099),
  alice: A(0xe1),
  bob: A(0xe2),
  lp: A(0xe3),
  receiver: A(0xe4),
  funder: A(0xe5),
  treasury: A(0xe6),
  keeper: A(0xe7),
  builder: A(0xb1),
  pythId: keccak256(toBytes("local:NVDA")),
  clFeed: A(0xc1),
  closePrice8: 19_000_000_000n,
  openPrice8: 18_800_000_000n,
  conf8: 9_000_000n,
  lastBlock: 40,
};
const S = SCENARIO;
const at = (address: Address, block: number, logIndex = 0) => ({ address, block, logIndex });
const L = (abi: Abi, name: string, args: Record<string, unknown>, where: ReturnType<typeof at>) =>
  fakeLog(abi, name, args, where);
const trade = (
  m: Address,
  owner: Address,
  outcome: number,
  isBuy: boolean,
  shares: bigint,
  gross: bigint,
  fee: bigint,
  builder: Address,
  prices: bigint[],
  block: number,
  li = 0,
) =>
  L(
    iLMSRMarketAbi,
    "Trade",
    { owner, outcome, isBuy, shares, gross, fee, builder, pricesWad: prices },
    at(m, block, li),
  );

export function scenarioLogs(): Log[] {
  const asset = {
    pythId: S.pythId,
    clFeed: S.clFeed,
    tickPrice8: 50_000_000,
    budgetAbove: 2_000n * E6,
    budgetRange: 2_000n * E6,
    budgetUpDown: 2_000n * E6,
    volBps: 300,
    listed: true,
  };
  return [
    L(
      exchangeCalendarAbi,
      "SessionSet",
      { dayId: D, openTs: BigInt(OPEN), closeTs: BigInt(CLOSE) },
      at(C.calendar, 10),
    ),
    L(stockTokenAllowListAbi, "AssetSet", { token: S.token, asset }, at(C.allowList, 11)),
    L(
      marketFactoryAbi,
      "MarketSkipped",
      { token: S.token, dayId: D, index: 1, reason: 5 },
      at(C.factory, 12, 0),
    ),
    L(housePoolAbi, "Allocated", { market: S.m0, budget: 2_000n * E6 }, at(C.pool, 12, 1)),
    L(housePoolAbi, "Allocated", { market: S.m2, budget: 2_000n * E6 }, at(C.pool, 12, 2)),
    L(housePoolAbi, "Allocated", { market: S.m3, budget: 2_000n * E6 }, at(C.pool, 12, 3)),
    L(
      marketFactoryAbi,
      "DayListed",
      {
        token: S.token,
        dayId: D,
        refPrice8: 18_812_000_000n,
        multiplier: E18,
        markets: [S.m0, A(0), S.m2, S.m3],
      },
      at(C.factory, 12, 4),
    ),
    L(
      housePoolAbi,
      "Deposit",
      { from: S.lp, receiver: S.lp, assets: 10_000n * E6, shares: 10_000n * E6 },
      at(C.pool, 13),
    ),
    trade(
      S.m0,
      S.alice,
      1,
      true,
      20n * E6,
      11n * E6,
      200_000n,
      S.builder,
      [4n * 10n ** 17n, 6n * 10n ** 17n],
      14,
    ),
    trade(
      S.m0,
      S.bob,
      0,
      true,
      10n * E6,
      4n * E6,
      100_000n,
      A(0),
      [5n * 10n ** 17n, 5n * 10n ** 17n],
      15,
      0,
    ),
    trade(
      S.m2,
      S.bob,
      2,
      true,
      5n * E6,
      2n * E6,
      50_000n,
      A(0),
      [3n * 10n ** 17n, 3n * 10n ** 17n, 4n * 10n ** 17n],
      15,
      1,
    ),
    trade(
      S.m0,
      S.alice,
      1,
      false,
      5n * E6,
      3n * E6,
      50_000n,
      A(0),
      [52n * 10n ** 16n, 48n * 10n ** 16n],
      16,
    ),
    trade(S.unknownMarket, S.alice, 1, true, 1n, 1n, 0n, A(0), [1n, 1n], 17),
    L(housePoolAbi, "WithdrawQueued", { id: 1n, owner: S.lp, shares: 5_000n * E6 }, at(C.pool, 18)),
    L(
      settlementOracleAbi,
      "OpenRecorded",
      { token: S.token, dayId: D, tier: 3, price8: S.openPrice8, conf8: S.conf8 },
      at(C.oracle, 19, 0),
    ),
    L(
      settlementOracleAbi,
      "OpenFinal",
      { token: S.token, dayId: D, price8: S.openPrice8, dayVoid: 0 },
      at(C.oracle, 19, 1),
    ),
    L(clsrStakingAbi, "Staked", { account: S.alice, amount: 1_000n * E18 }, at(C.staking, 20)),
    L(feeRouterAbi, "BountyFunded", { from: S.funder, amount: 100n * E6 }, at(C.router, 21)),
    L(
      settlementOracleAbi,
      "CloseSubmitted",
      {
        token: S.token,
        dayId: D,
        tier: 3,
        price8: S.closePrice8,
        conf8: S.conf8,
        publishTime: BigInt(CLOSE),
      },
      at(C.oracle, 22, 0),
    ),
    L(
      settlementOracleAbi,
      "CrossCheck",
      {
        token: S.token,
        dayId: D,
        roundId: (1n << 64n) | 1n,
        clAnswer: S.closePrice8,
        updatedAt: BigInt(CLOSE - 30),
        fresh: true,
        diffBps: 0n,
      },
      at(C.oracle, 22, 1),
    ),
    L(
      settlementOracleAbi,
      "DayFinal",
      { token: S.token, dayId: D, price8: S.closePrice8, dayVoid: 0 },
      at(C.oracle, 22, 2),
    ),
    L(iLMSRMarketAbi, "Resolved", { winner: 1, settlePrice8: S.closePrice8 }, at(S.m0, 23, 0)),
    L(
      iLMSRMarketAbi,
      "Voided",
      { reason: 3, voidPricesWad: [3n * 10n ** 17n, 3n * 10n ** 17n, 4n * 10n ** 17n] },
      at(S.m2, 23, 1),
    ),
    L(iLMSRMarketAbi, "Resolved", { winner: 1, settlePrice8: S.closePrice8 }, at(S.m3, 23, 2)),
    L(
      feeRouterAbi,
      "BountyCredited",
      { settler: S.keeper, requested: E6, credited: E6 },
      at(C.router, 23, 3),
    ),
    L(
      feeRouterAbi,
      "Distributed",
      {
        market: S.m0,
        total: 350_000n,
        toPool: 287_500n,
        toTreasury: 35_000n,
        toBounty: 17_500n,
        toBuilders: 10_000n,
        builderlessToPool: 7_500n,
      },
      at(C.router, 24),
    ),
    L(iLMSRMarketAbi, "Swept", { toPool: 1_990n * E6, feesToRouter: 0n }, at(S.m0, 25, 0)),
    L(
      housePoolAbi,
      "Swept",
      { market: S.m0, budget: 2_000n * E6, returned: 1_990n * E6 },
      at(C.pool, 25, 1),
    ),
    L(iLMSRMarketAbi, "Claimed", { account: S.alice, amount: 15n * E6 }, at(S.m0, 26)),
    L(iLMSRMarketAbi, "ClaimDeferred", { account: S.bob, amount: 2n * E6 }, at(S.m2, 27)),
    // processQueue order: the refused payout's WithdrawDeferred, then WithdrawProcessed.
    L(
      housePoolAbi,
      "WithdrawDeferred",
      { receiver: S.receiver, assets: 5_100n * E6 },
      at(C.pool, 28, 0),
    ),
    L(housePoolAbi, "WithdrawProcessed", { id: 1n, assets: 5_100n * E6 }, at(C.pool, 28, 1)),
    L(
      housePoolAbi,
      "WithdrawClaimed",
      { receiver: S.receiver, assets: 5_100n * E6 },
      at(C.pool, 29),
    ),
    L(feeRouterAbi, "BuilderClaimed", { builder: S.builder, amount: 10_000n }, at(C.router, 30)),
    L(marketFactoryAbi, "ListingPaused", { paused: false }, at(C.factory, 31, 0)),
    L(
      marketFactoryAbi,
      "TemplateSet",
      { strikeBps: [-100, 0, 100], edgeBps: [-50, 50], upDown: true },
      at(C.factory, 31, 1),
    ),
    L(marketFactoryAbi, "ListingBountySet", { amount: E6 }, at(C.factory, 31, 2)),
    L(marketFactoryAbi, "FeesSet", { baseFeeBps: 100, rampMaxBps: 300 }, at(C.factory, 31, 3)),
    L(
      marketFactoryAbi,
      "GuardianVoided",
      { market: A(0xa0ff), reasonHash: keccak256(toBytes("closure")) },
      at(C.factory, 31, 4),
    ),
    L(
      marketFactoryAbi,
      "SkipSet",
      { token: S.token, dayId: D + 1, skip: true },
      at(C.factory, 31, 5),
    ),
    L(
      settlementOracleAbi,
      "BountiesSet",
      { closeBounty: 2n * E6, batchBounty: E6, openBounty: 500_000n },
      at(C.oracle, 32),
    ),
    L(
      housePoolAbi,
      "LimitsSet",
      { maxBudgetBps: 75, maxReservedBps: 4_000, exitFeeBps: 25 },
      at(C.pool, 33, 0),
    ),
    L(
      housePoolAbi,
      "WithdrawInstant",
      { owner: S.lp, receiver: S.lp, shares: 100n * E6, assets: 99n * E6, exitFee: E6 },
      at(C.pool, 33, 1),
    ),
    L(feeRouterAbi, "TreasurySet", { treasury: S.treasury }, at(C.router, 34, 0)),
    L(
      feeRouterAbi,
      "TreasuryClaimed",
      { treasury: S.treasury, amount: 35_000n },
      at(C.router, 34, 1),
    ),
    L(feeRouterAbi, "PayoutDeferred", { to: S.builder, amount: 1n }, at(C.router, 34, 2)),
    L(clsrStakingAbi, "Unstaked", { account: S.alice, amount: 10n * E18 }, at(C.staking, 35, 0)),
    L(
      clsrStakingAbi,
      "TiersSet",
      { thresholds: [1_000n * E18, 10_000n * E18, 100_000n * E18] },
      at(C.staking, 35, 1),
    ),
  ];
}

const config = (kind: number, n: number, edges: bigint[]) => ({
  token: S.token,
  dayId: D,
  kind,
  n,
  edges,
  createdTs: T0 + 12 * 12,
  openTs: OPEN,
  haltTs: CLOSE - 600,
  closeTs: CLOSE,
  multiplierSnapshot: E18,
  bWad: 5_000n * E18,
  budget: 2_000n * E6,
  priorWad: Array.from({ length: n }, () => E18 / BigInt(n)),
  baseFeeBps: 100,
  rampMaxBps: 300,
});

export function scenarioReader() {
  const r = stubReader();
  r.state.dayInfos.set(`${S.token}|${D}`, {
    available: true,
    createdTs: T0 + 144,
    openTs: OPEN,
    closeTs: CLOSE,
    pythId: S.pythId,
    clFeed: S.clFeed,
    multiplierSnapshot: E18,
    refPrice8: 18_812_000_000n,
    markets: [S.m0, A(0), S.m2, S.m3],
  });
  r.state.configs.set(S.m0, config(0, 2, [18_800_000_000n]));
  r.state.configs.set(S.m2, config(1, 3, [18_500_000_000n, 19_000_000_000n]));
  r.state.configs.set(S.m3, config(2, 2, []));
  r.state.claimables.set(`${S.m0}|${S.alice}`, 15n * E6);
  r.state.claimables.set(`${S.m2}|${S.bob}`, 2n * E6);
  r.state.requests.set(1n, {
    available: true,
    owner: S.lp,
    requestedAt: T0 + 18 * 12,
    receiver: S.receiver,
    shares: 5_000n * E6,
  });
  r.state.flags.set(`${S.builder}|${S.m0}`, true);
  r.state.txs.set(txOf(23), {
    from: S.keeper,
    to: C.oracle,
    input: encodeFunctionData({
      abi: settlementOracleAbi,
      functionName: "settleMarkets",
      args: [S.token, D, 0n, 4n],
    }),
    value: 0n,
  });
  // The close is sent straight to the oracle (calldata); the open goes through a forwarding contract (trace).
  const forwarder = A(0xff01);
  r.state.txs.set(txOf(22), {
    from: S.keeper,
    to: C.oracle,
    input: encodeFunctionData({
      abi: settlementOracleAbi,
      functionName: "submitClose",
      args: [S.token, D, 3, [scenarioMock(S.closePrice8, CLOSE, CLOSE - 1)], (1n << 64n) | 1n],
    }),
    value: 1n,
  });
  const openCall = encodeFunctionData({
    abi: settlementOracleAbi,
    functionName: "recordOpen",
    args: [S.token, D, 3, [scenarioMock(S.openPrice8, OPEN, OPEN - 1)]],
  });
  r.state.txs.set(txOf(19), { from: S.keeper, to: forwarder, input: "0x12345678", value: 1n });
  r.state.traces.set(txOf(19), {
    from: S.keeper,
    to: forwarder,
    input: "0x12345678",
    calls: [{ from: forwarder, to: C.oracle, input: openCall }],
  });
  return r;
}

const MOCK_PRICE = [
  { name: "price", type: "int64" },
  { name: "conf", type: "uint64" },
  { name: "expo", type: "int32" },
  { name: "publishTime", type: "uint256" },
] as const;
/** The MockPyth layout the keeper's MockSource sends (abi.encode(PriceFeed, uint64 prevPublishTime)). */
export function scenarioMock(price8: bigint, publishTime: number, prev: number) {
  const p = { price: price8, conf: S.conf8, expo: -8, publishTime: BigInt(publishTime) };
  return encodeAbiParameters(
    [
      {
        type: "tuple",
        components: [
          { name: "id", type: "bytes32" },
          { name: "price", type: "tuple", components: MOCK_PRICE },
          { name: "emaPrice", type: "tuple", components: MOCK_PRICE },
        ],
      },
      { type: "uint64" },
    ],
    [{ id: S.pythId, price: p, emaPrice: p }, BigInt(prev)],
  );
}

/** A migrated database with the whole scenario ingested in one page (blocks 1–40). */
export async function seedScenario(
  t: TestDb,
  over: Partial<IndexerCtx> = {},
): Promise<IndexerCtx & { stub: ReturnType<typeof scenarioReader> }> {
  const stub = scenarioReader();
  const ix = await testCtx(t, stub, over);
  await ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs: scenarioLogs() });
  return Object.assign(ix, { stub });
}

/** The scenario with the derived steps installed and the day's proof bundle built by the bundle job (the API's read
 *  tests start from this). MockPyth updates verify at level 1. */
export async function seedFull(
  t: TestDb,
): Promise<IndexerCtx & { stub: ReturnType<typeof scenarioReader> }> {
  const stub = scenarioReader();
  const ix = await testCtx(t, stub);
  installDerived(ix);
  await ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs: scenarioLogs() });
  await bundleJob.run(ix);
  // As the indexer does after its first catch-up: the scenario's day is weeks behind the wall clock, and a Timescale
  // policy run that overlapped the page's commit can leave those rows below price_1m's watermark until its next run
  // (the history tests read the aggregate). Retried past a concurrent policy run.
  await refreshPrice1m(t.sql, null, { attempts: 30, backoffMs: 100 });
  return Object.assign(ix, { stub });
}
