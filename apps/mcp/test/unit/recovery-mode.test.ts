// Task 11 (spec D31–D35, §8b): the exits built from the chain. The API is mocked as unreachable (or refused, in
// recovery mode) and the chain is the fake port: no network.
import { describe, expect, test } from "bun:test";
import {
  calendar,
  clsrStakingAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  poolCopy,
  settlement,
} from "@closari/core";
import {
  type Address,
  decodeFunctionData,
  encodeErrorResult,
  type Hex,
  RpcRequestError,
  zeroAddress,
} from "viem";
import { ChainReader, instantWithdrawQuote, type PoolView } from "../../src/chain/reader.ts";
import type { McpConfig } from "../../src/config.ts";
import {
  CHAIN_REVERTED,
  ERROR_HINTS,
  EXIT_TABLE,
  MCP_MESSAGES,
  MODE_REASON_API_DOWN,
  MODE_REASON_API_DOWN_RECENT,
  NEXT_STEPS,
  RECOVERY_TEXT,
  SAFETY_NETS,
} from "../../src/copy.ts";
import { ApiBreaker } from "../../src/mode.ts";
import { getPositions } from "../../src/tools/account.ts";
import {
  buildLpClaim,
  buildLpWithdraw,
  buildUnstake,
  LP_DECIMALS_TIMEOUT_MS,
  recoveryInfo,
} from "../../src/tools/recovery.ts";
import { buildClaim, buildTrade } from "../../src/tools/trade.ts";
import { isoTime } from "../../src/units.ts";
import {
  addr,
  CONTRACTS,
  dayListedLog,
  downError,
  FACTORY,
  FakeChain,
  SECRET_RPC,
  tradeLog,
} from "../chain-fake.ts";
import { BUILD_EIP3009 } from "../fixtures.ts";
import { connect, env, type Route, structured, textOf } from "../support.ts";

const OWNER = addr(0xa1);
const RECV = addr(0xa3);
const M1 = addr(0x101); // resolved: 25 USDC claimable
const M2 = addr(0x102); // trading: 7 shares of outcome 1
const M3 = addr(0x103); // listed, never traded by OWNER
const HALT = 1_800_000_600;
const HEAD_TS = 1_800_000_000;
const E18 = 10n ** 18n;
/** LP shares: HousePool.decimals() is pure and returns 6. */
const LP = 10n ** 6n;
const tools = [
  getPositions,
  buildClaim,
  buildTrade,
  buildLpClaim,
  buildLpWithdraw,
  buildUnstake,
  recoveryInfo,
];

function market(
  p: FakeChain,
  m: Address,
  o: { state: number; claim: bigint; shares: bigint[]; kind?: number },
) {
  p.on(m, "config", {
    token: addr(0x70),
    dayId: 20_000,
    kind: o.kind ?? 0,
    n: o.shares.length,
    edges: [],
    createdTs: 1n,
    openTs: 2n,
    haltTs: BigInt(HALT),
    closeTs: BigInt(HALT + 23_400),
    multiplierSnapshot: E18,
    bWad: E18,
    budget: 10n ** 9n,
    priorWad: o.shares.map(() => E18 / BigInt(o.shares.length)),
    baseFeeBps: 100,
    rampMaxBps: 200,
  });
  p.on(m, "state", o.state);
  p.on(m, "claimable", o.claim);
  p.on(m, "shares", (args: readonly unknown[]) => o.shares[Number(args[1])] ?? 0n);
}

type PoolState = Partial<{
  balance: bigint;
  owed: bigint;
  freeCash: bigint;
  queued: bigint;
  matured: boolean;
}>;
function chainSetup(o: { pool?: PoolState } = {}) {
  const port = new FakeChain().withContracts();
  port.logs.push(
    dayListedLog(20n, [M1, M2, M3]),
    tradeLog(M1, 30n, OWNER),
    tradeLog(M2, 40n, OWNER, 1),
  );
  market(port, M1, { state: 1, claim: 25_000_000n, shares: [25_000_000n, 0n] });
  market(port, M2, { state: 0, claim: 0n, shares: [0n, 7_000_000n] });
  market(port, M3, { state: 0, claim: 0n, shares: [0n, 0n] });
  port.on(M2, "quoteSell", [1_300_000n, 13_000n]);
  const pool = o.pool ?? {};
  const P = CONTRACTS.pool;
  port.on(P, "balanceOf", pool.balance ?? 50n * LP);
  port.on(P, "decimals", 6);
  port.on(P, "owedWithdrawal", pool.owed ?? 0n);
  port.on(P, "navInstant", 1_000n * 10n ** 6n);
  port.on(P, "totalSupply", 1_000n * LP);
  port.on(P, "freeCash", pool.freeCash ?? 100n * 10n ** 6n);
  port.on(P, "queuedAssetsEstimate", pool.queued ?? 5n * 10n ** 6n);
  port.on(P, "limits", [200, 5_000, 50]);
  port.on(P, "tradedLiveMarkets", 0n);
  port.on(P, "maturedQueuePending", pool.matured ?? false);
  port.on(CONTRACTS.staking, "matureOf", 9n * E18);
  port.on(CONTRACTS.staking, "pendingOf", [4n * E18, 1_700_000_000n]);
  port.on(CONTRACTS.clsr, "decimals", 18);
  port.head = { number: 1_000n, timestamp: HEAD_TS };
  const gasCalls: { from: Address; to: Address; data: Hex }[] = [];
  const estimate = port.estimateGas.bind(port);
  port.estimateGas = (tx) => {
    gasCalls.push(tx);
    return estimate(tx);
  };
  const lines: string[] = [];
  const log = (level: string, msg: string, f: Record<string, unknown> = {}) => {
    lines.push(
      JSON.stringify({ level, msg, ...f }, (_k, v) => (typeof v === "bigint" ? `${v}` : v)),
    );
  };
  const reader = new ChainReader(port, FACTORY, 0n, log, { sleep: async () => {} });
  return { port, reader, gasCalls, lines };
}

/** Every API path the exit tools use, unreachable. */
const DOWN: Route[] = [
  { method: "GET", path: `/v1/positions/${OWNER}`, throws: "network" },
  { method: "POST", path: "/v1/claims/build", throws: "network" },
  { method: "POST", path: "/v1/trades/build", throws: "network" },
  { method: "GET", path: `/v1/accounts/${RECV}`, throws: "network" },
  { method: "GET", path: "/v1/pool", throws: "network" },
  { method: "POST", path: "/v1/pool/build", throws: "network" },
  { method: "GET", path: "/v1/status", throws: "network" },
];

async function recovery(o: { pool?: PoolState; cfg?: Partial<McpConfig> } = {}) {
  const c = chainSetup(o);
  const s = await connect(DOWN, {
    tools,
    cfg: { mode: "recovery", ...o.cfg },
    chain: c.reader,
  });
  return { ...c, s };
}

type Sc = Record<string, unknown> & {
  data: Record<string, unknown>;
  display?: Record<string, unknown>;
  nextSteps?: string[];
  mode: string;
  modeReason?: string;
  error?: { code: string; message: string; details?: Record<string, unknown>; hint?: string };
};
const sc = (r: unknown) => structured<Sc>(r);
const call = (
  s: Awaited<ReturnType<typeof connect>>,
  name: string,
  args: Record<string, unknown>,
) => s.client.callTool({ name, arguments: args });

/** Every result, errors included, carries its mode (D35). */
const seen: { tool: string; mode: unknown }[] = [];
async function run(
  s: Awaited<ReturnType<typeof connect>>,
  name: string,
  args: Record<string, unknown>,
) {
  const r = await call(s, name, args);
  seen.push({ tool: name, mode: sc(r).mode });
  return r;
}

describe("closari_get_positions from the chain (D34)", () => {
  test("after the halt, by the chain's own time, a position waits for its result", async () => {
    const { s, port } = await recovery();
    port.head = { number: 1_000n, timestamp: HALT };
    const r = await run(s, "closari_get_positions", { account: OWNER });
    expect(textOf(r)).toStartWith(
      "[recovery mode] 1 open position (1 waits for its result and can be neither sold nor claimed until then), 1 holding in settled markets;",
    );
    const shown = (sc(r).display as { positions: { openForTrading: boolean }[] }).positions;
    expect(shown.map((p) => p.openForTrading)).toEqual([false, false]);
    await s.close();
  });

  test("positions, claimable, an empty deferred list with its note, and the LP and staking blocks", async () => {
    const { s, port } = await recovery();
    port.advance = 3n; // a second getBlock would move: every read must be pinned to one block
    const r = await run(s, "closari_get_positions", { account: OWNER.toLowerCase() });
    expect(r.isError).toBeFalsy();
    const x = sc(r);
    expect(x.mode).toBe("recovery");
    expect(x.data).toEqual({
      account: OWNER,
      block: 1000,
      positions: [
        {
          market: M1,
          ticker: null,
          date: calendar.isoOf(20_000),
          kind: "ABOVE",
          state: "RESOLVED",
          haltTs: HALT,
          outcome: 0,
          shares: "25000000",
        },
        {
          market: M2,
          ticker: null,
          date: calendar.isoOf(20_000),
          kind: "ABOVE",
          state: "TRADING",
          haltTs: HALT,
          outcome: 1,
          shares: "7000000",
        },
      ],
      claimable: [{ market: M1, amount: "25000000" }],
      deferred: [],
      lp: {
        pool: CONTRACTS.pool,
        balance: (50n * LP).toString(),
        decimals: 6,
        owedWithdrawal: "0",
      },
      staking: {
        open: true,
        staking: CONTRACTS.staking,
        decimals: 18,
        mature: (9n * E18).toString(),
        pending: (4n * E18).toString(),
      },
    });
    expect(x.deferredNote).toBe(RECOVERY_TEXT.deferredNote);
    expect(x.display).toMatchObject({
      positions: [
        {
          market: M1,
          ticker: null,
          outcome: 0,
          outcomeLabel: "no",
          shares: "25",
          state: "RESOLVED",
          claim: RECOVERY_TEXT.settledToClaim,
        },
        {
          market: M2,
          ticker: null,
          outcome: 1,
          outcomeLabel: "yes, above the strike",
          shares: "7",
          state: "TRADING",
          haltTime: isoTime(HALT),
        },
      ],
      claimable: [{ market: M1, amount: "25.00 USDC" }],
      deferred: [],
      lp: { balance: "50 LP shares", owedWithdrawal: "0.00 USDC" },
      staking: { mature: "9 CLSR", pending: "4 CLSR" },
    });
    expect(
      textOf(r).startsWith(
        "[recovery mode] 1 open position, 1 holding in settled markets; 25.00 USDC claimable now in 1 market.",
      ),
    ).toBe(true);
    const blocks = new Set(
      port.readCalls.filter((c) => c.blockNumber !== undefined).map((c) => c.blockNumber),
    );
    expect([...blocks]).toEqual([1_000n]);
    expect(s.calls.length).toBe(0);
    await s.close();
  });
});

describe("closari_build_claim from the chain (D34)", () => {
  test("one claim(account) per market with claimable above zero; total, display and next steps as in API mode", async () => {
    const { s } = await recovery();
    const r = await run(s, "closari_build_claim", { account: OWNER });
    const x = sc(r);
    expect(x.mode).toBe("recovery");
    const calls = x.data.calls as {
      market: Address;
      amount: string;
      to: Address;
      data: Hex;
      value: string;
    }[];
    expect(calls.map(({ data: _d, ...c }) => c)).toEqual([
      { market: M1, amount: "25000000", to: M1, value: "0" },
    ]);
    const d = decodeFunctionData({ abi: iLMSRMarketAbi, data: calls[0]?.data as Hex });
    expect([d.functionName, d.args]).toEqual(["claim", [OWNER]]);
    expect(x.display).toEqual({
      total: "25.00 USDC",
      perMarket: [{ market: M1, amount: "25.00 USDC" }],
      note: expect.any(String),
    });
    expect(x.nextSteps).toEqual([NEXT_STEPS.claim]);
    expect(
      textOf(r).startsWith("[recovery mode] 1 claim transaction for 25.00 USDC in total."),
    ).toBe(true);
    expect(s.calls.length).toBe(0);
    await s.close();
  });

  test("the markets filter: a market with nothing to claim gives the nothing-to-claim result", async () => {
    const { s, port } = await recovery();
    const r = await run(s, "closari_build_claim", { account: OWNER, markets: [M2.toLowerCase()] });
    expect(textOf(r).startsWith(`[recovery mode] ${NEXT_STEPS.nothingToClaim}`)).toBe(true);
    expect((sc(r).data.calls as unknown[]).length).toBe(0);
    // Only the filtered market is read.
    expect(port.readCalls.some((c) => c.address === M1 && c.functionName === "claimable")).toBe(
      false,
    );
    await s.close();
  });
});

describe("closari_build_lp_claim from the chain (D34)", () => {
  test("owedWithdrawal above zero: claimWithdrawal(receiver) encoded locally, to the pool", async () => {
    const { s } = await recovery({ pool: { owed: 2_500_000n } });
    const r = await run(s, "closari_build_lp_claim", { receiver: RECV });
    const x = sc(r);
    expect(x.mode).toBe("recovery");
    expect(x.data.owedWithdrawal).toBe("2500000");
    const c = x.data.call as { kind: string; call: { to: Address; data: Hex; value: string } };
    expect(c.kind).toBe("claimWithdrawal");
    expect([c.call.to, c.call.value]).toEqual([CONTRACTS.pool, "0"]);
    const d = decodeFunctionData({ abi: housePoolAbi, data: c.call.data });
    expect([d.functionName, d.args]).toEqual(["claimWithdrawal", [RECV]]);
    expect(x.display).toMatchObject({ owed: "2.50 USDC" });
    expect(x.nextSteps).toEqual([RECOVERY_TEXT.lpClaimSend]);
    expect(s.calls.length).toBe(0);
    await s.close();
  });

  test("nothing owed: no call; a matured queued request points to processQueue", async () => {
    const { s } = await recovery({ pool: { matured: true } });
    const r = await run(s, "closari_build_lp_claim", { receiver: RECV });
    expect(textOf(r).startsWith(`[recovery mode] ${RECOVERY_TEXT.noLpOwed}`)).toBe(true);
    expect(sc(r).data).toEqual({ receiver: RECV, owedWithdrawal: "0", block: 1000 });
    expect(sc(r).nextSteps).toEqual([RECOVERY_TEXT.processQueue]);
    await s.close();
    const plain = await recovery();
    const p = await run(plain.s, "closari_build_lp_claim", { receiver: RECV });
    expect(sc(p).nextSteps).toBeUndefined();
    await plain.s.close();
  });
});

describe("closari_build_trade in recovery mode: sells only (D34)", () => {
  const sell = { address: M2, owner: OWNER, outcome: 1, shares: "2", side: "sell" };

  test("quoteSell at the head, minNet from slippage, the deadline, the builder, and gas = estimate × 1.25 + 80,000", async () => {
    const { s, port, gasCalls } = await recovery({ cfg: { builder: addr(0xcc) } });
    port.gas = 100_001n;
    const r = await run(s, "closari_build_trade", sell);
    expect(r.isError).toBeFalsy();
    const x = sc(r);
    expect(x.mode).toBe("recovery");
    const net = 1_300_000n - 13_000n;
    const minNet = (net * 9_950n) / 10_000n;
    const data = x.data as {
      mode: string;
      intent: Record<string, unknown>;
      quote: Record<string, unknown>;
      direct: { to: Address; data: Hex; value: string; gas: string };
      approve: null;
      typedData: null;
      gasSource: string;
    };
    expect(data.mode).toBe("direct");
    expect(data.approve).toBeNull();
    expect(data.typedData).toBeNull();
    expect(data.gasSource).toBe("estimate");
    // 100,001 × 1.25 = 125,001.25, rounded up, and 80,000 for the start of the void window.
    expect(data.direct.gas).toBe("205002");
    expect([data.direct.to, data.direct.value]).toEqual([M2, "0"]);
    const d = decodeFunctionData({ abi: iLMSRMarketAbi, data: data.direct.data });
    expect(d.functionName).toBe("sell");
    expect(d.args).toEqual([1, 2_000_000n, minNet, BigInt(HEAD_TS + 120), addr(0xcc)]);
    expect(data.intent).toMatchObject({
      market: M2,
      owner: OWNER,
      outcome: 1,
      shares: "2000000",
      maxTotal: minNet.toString(),
      deadline: String(HEAD_TS + 120),
      builder: addr(0xcc),
    });
    expect(data.quote).toMatchObject({
      block: 1000,
      side: "sell",
      gross: "1300000",
      fee: "13000",
      total: net.toString(),
      haltTs: HALT,
    });
    expect(gasCalls).toEqual([{ from: OWNER, to: M2, data: data.direct.data }]);
    const q = port.readCalls.find((c) => c.functionName === "quoteSell");
    expect(q?.args).toEqual([1, 2_000_000n, OWNER]);
    expect(q?.blockNumber).toBe(1_000n);
    expect(x.display).toMatchObject({
      total: "1.287 USDC",
      limit: "1.2805 USDC",
      limitMeaning: "least USDC received, after the fee",
      deadline: isoTime(HEAD_TS + 120),
      gasLimit: data.direct.gas,
    });
    expect(x.nextSteps).toEqual([NEXT_STEPS.directSell]);
    expect(textOf(r)).toContain(`from the chain at block 1000. ${poolCopy.CONTRACT_REVIEW}\n`);
    expect(
      textOf(r).startsWith(
        "[recovery mode] Built a sell of 2 shares of outcome 1 (yes, above the strike, direct)",
      ),
    ).toBe(true);
    expect(s.calls.length).toBe(0);
    await s.close();
  });

  test("minNet, slippage, a deadline past the halt (capped at haltTs − 1) and the builder input", async () => {
    const { s } = await recovery({ cfg: { builder: addr(0xcc) } });
    const r = await run(s, "closari_build_trade", {
      ...sell,
      minNet: "1.2",
      deadline: HALT + 1_000,
      builder: addr(0xbb),
    });
    const d = decodeFunctionData({
      abi: iLMSRMarketAbi,
      data: (sc(r).data as { direct: { data: Hex } }).direct.data,
    });
    expect(d.args).toEqual([1, 2_000_000n, 1_200_000n, BigInt(HALT - 1), addr(0xbb)]);
    const slip = await run(s, "closari_build_trade", { ...sell, slippageBps: 100 });
    const d2 = decodeFunctionData({
      abi: iLMSRMarketAbi,
      data: (sc(slip).data as { direct: { data: Hex } }).direct.data,
    });
    expect(d2.args?.[2]).toBe(((1_300_000n - 13_000n) * 9_900n) / 10_000n);
    await s.close();
    const none = await recovery();
    const z = await run(none.s, "closari_build_trade", sell);
    const d3 = decodeFunctionData({
      abi: iLMSRMarketAbi,
      data: (sc(z).data as { direct: { data: Hex } }).direct.data,
    });
    expect(d3.args?.[4]).toBe(zeroAddress);
    await none.s.close();
  });

  test("an estimate that fails without a decoded revert falls back to 500,000 × 1.25 + 80,000", async () => {
    const { s, port, lines } = await recovery();
    port.gas = downError;
    const r = await run(s, "closari_build_trade", sell);
    const data = sc(r).data as { direct: { gas: string }; gasSource: string };
    expect([data.direct.gas, data.gasSource]).toEqual(["705000", "fallback"]);
    expect(sc(r).nextSteps).toEqual([NEXT_STEPS.directSell, RECOVERY_TEXT.gasFallback]);
    expect(`${textOf(r)}${lines.join("")}`).not.toContain("secret");
    await s.close();
  });

  test("a decoded revert is SIMULATION_REVERTED with its name", async () => {
    const { s, port } = await recovery();
    port.gas = () =>
      new RpcRequestError({
        body: { method: "eth_estimateGas" },
        error: {
          code: 3,
          message: "execution reverted",
          data: encodeErrorResult({ abi: iLMSRMarketAbi, errorName: "Expired" }),
        },
        url: SECRET_RPC,
      });
    const r = await run(s, "closari_build_trade", sell);
    expect(r.isError).toBe(true);
    expect(sc(r).error).toMatchObject({
      code: "SIMULATION_REVERTED",
      message: CHAIN_REVERTED,
      details: { error: "Expired" },
    });
    expect(sc(r).mode).toBe("recovery");
    expect(textOf(r)).not.toContain("secret");
    await s.close();
  });

  test("refusals: not trading, halted, not a market, more shares than held, a wrong outcome", async () => {
    const { s, port } = await recovery();
    const code = async (args: Record<string, unknown>) => {
      const r = await run(s, "closari_build_trade", { ...sell, ...args });
      expect(r.isError).toBe(true);
      expect(sc(r).mode).toBe("recovery");
      return sc(r).error;
    };
    expect(await code({ address: M1, outcome: 0 })).toMatchObject({
      code: "MARKET_NOT_TRADING",
      message: RECOVERY_TEXT.marketNotTrading,
    });
    expect(await code({ address: addr(0xdead) })).toMatchObject({
      code: "NOT_FOUND",
      message: RECOVERY_TEXT.notMarket,
    });
    expect((await code({ shares: "7.000001" }))?.code).toBe("BAD_INPUT");
    expect((await code({ outcome: 2 }))?.details?.field).toBe("outcome");
    expect((await code({ mode: "permit2" }))?.details?.field).toBe("mode");
    // In the last second before the halt no deadline is left for a sell.
    for (const timestamp of [HALT - 1, HALT]) {
      port.head = { number: 1_000n, timestamp };
      expect(await code({})).toMatchObject({
        code: "MARKET_HALTED",
        message: RECOVERY_TEXT.marketHalted,
        hint: ERROR_HINTS.MARKET_HALTED,
      });
    }
    expect(port.readCalls.some((c) => c.functionName === "quoteSell")).toBe(false);
    await s.close();
  });

  test("a buy is RECOVERY_EXITS_ONLY: no API call and nothing read for it", async () => {
    const { s, port, gasCalls } = await recovery();
    const r = await run(s, "closari_build_trade", { ...sell, side: "buy", maxTotal: "2" });
    expect(r.isError).toBe(true);
    expect(sc(r).error).toMatchObject({
      code: "RECOVERY_EXITS_ONLY",
      message: MCP_MESSAGES.RECOVERY_EXITS_ONLY,
    });
    expect(sc(r).mode).toBe("recovery");
    expect(textOf(r).startsWith("[recovery mode] RECOVERY_EXITS_ONLY: ")).toBe(true);
    expect([s.calls.length, port.readCalls.length, gasCalls.length]).toEqual([0, 0, 0]);
    await s.close();
  });
});

const poolView = (balance = 50n * LP): PoolView => ({
  pool: CONTRACTS.pool,
  block: 1_000n,
  balance,
  decimals: 6,
  owedWithdrawal: 0n,
  navInstant: 1_000n * 10n ** 6n,
  totalSupply: 1_000n * LP,
  freeCash: 100n * 10n ** 6n,
  queuedAssetsEstimate: 5n * 10n ** 6n,
  instantAvailable: 95n * 10n ** 6n,
  exitFeeBps: 50,
  tradedLiveMarkets: 0n,
  maturedQueuePending: false,
});

describe("closari_build_lp_withdraw (D34)", () => {
  test("recovery, instant: the pool's own quote less 0.5% as minAssets; withdrawInstant encoded to the pool", async () => {
    const { s } = await recovery();
    const r = await run(s, "closari_build_lp_withdraw", {
      owner: OWNER,
      shares: "10",
      kind: "instant",
      receiver: RECV,
    });
    const x = sc(r);
    expect(x.mode).toBe("recovery");
    const q = instantWithdrawQuote(poolView(), 10n * LP);
    expect([q.gross, q.fee, q.assets]).toEqual([10_000_000n, 50_000n, 9_950_000n]);
    const min = (q.assets * 9_950n) / 10_000n;
    const c = x.data.call as { to: Address; data: Hex; value: string };
    expect([c.to, c.value]).toEqual([CONTRACTS.pool, "0"]);
    const d = decodeFunctionData({ abi: housePoolAbi, data: c.data });
    expect([d.functionName, d.args]).toEqual(["withdrawInstant", [10n * LP, RECV, min]]);
    expect(x.data).toMatchObject({
      kind: "withdrawInstant",
      owner: OWNER,
      receiver: RECV,
      shares: (10n * LP).toString(),
      decimals: 6,
      minAssets: min.toString(),
      quote: { gross: "10000000", fee: "50000", assets: "9950000" },
    });
    expect(x.display).toMatchObject({
      shares: "10 LP shares",
      minAssets: "9.9002 USDC",
      expectedAssets: "9.95 USDC",
      exitFee: "0.05 USDC",
      decimals: RECOVERY_TEXT.lpDecimalsChain,
    });
    // The money goes to somebody else: that is said before anything else.
    const warning = RECOVERY_TEXT.lpOtherReceiver(RECV, OWNER);
    expect(warning).toContain(`goes to ${RECV}, which is not the owner ${OWNER}`);
    expect(x.nextSteps).toEqual([warning, RECOVERY_TEXT.lpSend]);
    expect(textOf(r)).toContain(`${warning} Built an instant LP withdrawal`);
    expect(s.calls.length).toBe(0);
    // The owner named as the receiver, in whatever spelling, is no other receiver.
    for (const receiver of [undefined, OWNER, OWNER.toLowerCase()]) {
      const same = await run(s, "closari_build_lp_withdraw", {
        owner: OWNER,
        shares: "10",
        kind: "instant",
        ...(receiver ? { receiver } : {}),
      });
      expect(textOf(same)).not.toContain("WARNING");
    }
    await s.close();
  });

  test("recovery, queued: requestWithdraw(shares, owner) and the queue step; an explicit minAssets is kept", async () => {
    const { s } = await recovery();
    const r = await run(s, "closari_build_lp_withdraw", {
      owner: OWNER,
      shares: "2.5",
      kind: "queued",
    });
    const c = sc(r).data.call as { data: Hex };
    const d = decodeFunctionData({ abi: housePoolAbi, data: c.data });
    expect([d.functionName, d.args]).toEqual(["requestWithdraw", [2_500_000n, OWNER]]);
    expect(sc(r).nextSteps).toEqual([RECOVERY_TEXT.lpSend, RECOVERY_TEXT.lpQueued]);
    expect(RECOVERY_TEXT.lpQueued).toBe(
      "The pool pays queued requests in order; when it has paid, closari_build_lp_claim shows anything owed.",
    );
    const m = await run(s, "closari_build_lp_withdraw", {
      owner: OWNER,
      shares: "1",
      kind: "instant",
      minAssets: "0.5",
    });
    const dm = decodeFunctionData({
      abi: housePoolAbi,
      data: (sc(m).data.call as { data: Hex }).data,
    });
    expect(dm.args?.[2]).toBe(500_000n);
    // 1 share pays 0.995 USDC now: a higher minimum would revert Slippage, so it is refused here.
    const high = await run(s, "closari_build_lp_withdraw", {
      owner: OWNER,
      shares: "1",
      kind: "instant",
      minAssets: "0.996",
    });
    expect([sc(high).error?.code, sc(high).error?.details?.field]).toEqual([
      "BAD_INPUT",
      "minAssets",
    ]);
    await s.close();
  });

  test("recovery refusals: more than the balance, minAssets on a queued request, an instant exit free cash cannot cover", async () => {
    const { s } = await recovery({ pool: { freeCash: 10n * 10n ** 6n, queued: 5n * 10n ** 6n } });
    const over = await run(s, "closari_build_lp_withdraw", {
      owner: OWNER,
      shares: "51",
      kind: "queued",
    });
    expect([sc(over).error?.code, sc(over).error?.details?.field]).toEqual(["BAD_INPUT", "shares"]);
    const qm = await run(s, "closari_build_lp_withdraw", {
      owner: OWNER,
      shares: "1",
      kind: "queued",
      minAssets: "1",
    });
    expect(sc(qm).error?.details?.field).toBe("minAssets");
    // 10 shares → 9.95 USDC; free cash after the queue is 5 USDC.
    const short = await run(s, "closari_build_lp_withdraw", {
      owner: OWNER,
      shares: "10",
      kind: "instant",
    });
    expect(sc(short).error).toMatchObject({
      code: "SIMULATION_REVERTED",
      details: { error: "InsufficientFreeCash" },
      hint: RECOVERY_TEXT.instantShort,
    });
    expect(sc(short).mode).toBe("recovery");
    // A queued request still works.
    const q = await run(s, "closari_build_lp_withdraw", {
      owner: OWNER,
      shares: "10",
      kind: "queued",
    });
    expect(q.isError).toBeFalsy();
    await s.close();
  });

  const poolBody = (extra: Record<string, unknown>) => ({
    method: "GET" as const,
    path: "/v1/pool",
    body: env({ freeCash: "100000000", ...extra }),
  });
  const built = (kind: string) => ({
    method: "POST" as const,
    path: "/v1/pool/build",
    body: env({ kind, call: { to: CONTRACTS.pool, data: "0xabcdef01", value: "0" } }),
  });

  test("API mode, instant: POST /v1/pool/build with base units and the API's decimals; minAssets from the pool response", async () => {
    const s = await connect(
      [
        poolBody({
          decimals: 6,
          navInstant: "1000000000",
          totalSupply: (1_000n * LP).toString(),
          limits: { exitFeeBps: 50 },
        }),
        built("withdrawInstant"),
      ],
      { tools, cfg: { mode: "api" } },
    );
    const r = await run(s, "closari_build_lp_withdraw", {
      owner: OWNER,
      shares: "10",
      kind: "instant",
    });
    expect(r.isError).toBeFalsy();
    expect(s.calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      "GET /v1/pool",
      "POST /v1/pool/build",
    ]);
    expect(s.calls[1]?.body).toEqual({
      kind: "withdrawInstant",
      owner: OWNER,
      shares: (10n * LP).toString(),
      minAssets: "9900250",
    });
    const x = sc(r);
    expect(x.mode).toBe("api");
    expect(x.data).toMatchObject({
      kind: "withdrawInstant",
      call: { to: CONTRACTS.pool, data: "0xabcdef01", value: "0" },
      minAssets: "9900250",
    });
    expect(x.display).toMatchObject({ decimals: RECOVERY_TEXT.lpDecimalsApi });
    expect(x.meta).toBeDefined();
    await s.close();
  });

  test("API mode, queued with a receiver; no decimals anywhere means the pool's fixed 6, and it says so", async () => {
    const s = await connect([poolBody({}), built("requestWithdraw")], {
      tools,
      cfg: { mode: "api" },
    });
    const r = await run(s, "closari_build_lp_withdraw", {
      owner: OWNER,
      shares: "1.5",
      kind: "queued",
      receiver: RECV,
    });
    expect(s.calls[1]?.body).toEqual({
      kind: "requestWithdraw",
      owner: OWNER,
      shares: "1500000",
      receiver: RECV,
    });
    expect(sc(r).display).toMatchObject({ decimals: RECOVERY_TEXT.lpDecimalsDefault });
    expect(sc(r).nextSteps).toEqual([
      RECOVERY_TEXT.lpOtherReceiver(RECV, OWNER),
      RECOVERY_TEXT.lpSend,
      RECOVERY_TEXT.lpQueued,
    ]);
    await s.close();
  });

  test("API mode, instant: an explicit minAssets is sent; without one and without NAV data it is BAD_INPUT before any build", async () => {
    const s = await connect([poolBody({ decimals: 6 }), built("withdrawInstant")], {
      tools,
      cfg: { mode: "api" },
    });
    await run(s, "closari_build_lp_withdraw", {
      owner: OWNER,
      shares: "3",
      kind: "instant",
      minAssets: "2.9",
    });
    expect(s.calls[1]?.body).toEqual({
      kind: "withdrawInstant",
      owner: OWNER,
      shares: "3000000",
      minAssets: "2900000",
    });
    const bad = await run(s, "closari_build_lp_withdraw", {
      owner: OWNER,
      shares: "3",
      kind: "instant",
    });
    expect([sc(bad).error?.code, sc(bad).error?.details?.field, sc(bad).mode]).toEqual([
      "BAD_INPUT",
      "minAssets",
      "api",
    ]);
    expect(s.calls.filter((c) => c.method === "POST").length).toBe(1);
    await s.close();
  });

  test("auto mode: the API unreachable moves it to the chain", async () => {
    const c = chainSetup();
    const s = await connect(DOWN, { tools, chain: c.reader });
    const r = await run(s, "closari_build_lp_withdraw", {
      owner: OWNER,
      shares: "1",
      kind: "queued",
    });
    expect([sc(r).mode, sc(r).modeReason]).toEqual(["recovery", MODE_REASON_API_DOWN]);
    expect((sc(r).data as { kind: string }).kind).toBe("requestWithdraw");
    await s.close();
  });
});

describe("closari_build_unstake (D34)", () => {
  test("unstake(amount) to staking with the token's decimals; mode recovery in every mode, with no API call", async () => {
    for (const mode of ["recovery", "api", "auto"] as const) {
      const c = chainSetup();
      const s = await connect(DOWN, { tools, cfg: { mode }, chain: c.reader });
      const r = await run(s, "closari_build_unstake", { account: OWNER, amount: "5" });
      expect(r.isError).toBeFalsy();
      const x = sc(r);
      expect(x.mode).toBe("recovery");
      const call = x.data.call as { to: Address; data: Hex; value: string };
      expect([call.to, call.value]).toEqual([CONTRACTS.staking, "0"]);
      const d = decodeFunctionData({ abi: clsrStakingAbi, data: call.data });
      expect([d.functionName, d.args]).toEqual(["unstake", [5n * E18]]);
      expect(x.display).toMatchObject({
        amount: "5 CLSR",
        fromPending: "4 CLSR",
        fromMature: "1 CLSR",
      });
      expect(x.nextSteps).toEqual([RECOVERY_TEXT.unstakeSend]);
      expect(s.calls.length).toBe(0);
      await s.close();
    }
  });

  test("before the staking contract is deployed: said plainly, and every other exit is as always", async () => {
    const c = chainSetup();
    c.port.empty.add(CONTRACTS.staking);
    const s = await connect(DOWN, { tools, cfg: { mode: "recovery" }, chain: c.reader });
    const r = await run(s, "closari_build_unstake", { account: OWNER, amount: "5" });
    expect(sc(r).error).toMatchObject({
      code: "STAKING_NOT_OPEN",
      message: MCP_MESSAGES.STAKING_NOT_OPEN,
    });
    const p = await run(s, "closari_get_positions", { account: OWNER });
    expect(p.isError).toBeFalsy();
    expect(sc(p).data.staking).toEqual({
      open: false,
      staking: null,
      decimals: null,
      mature: "0",
      pending: "0",
    });
    expect((sc(p).display as { staking: object }).staking).toEqual({
      note: MCP_MESSAGES.STAKING_NOT_OPEN,
    });
    const i = await run(s, "closari_recovery_info", { account: OWNER });
    expect(i.isError).toBeFalsy();
    expect(textOf(i)).toContain(`LP shares. ${MCP_MESSAGES.STAKING_NOT_OPEN}`);
    expect(sc(i).data.chain).toMatchObject({ reachable: true, contracts: { clsr: null } });
    await s.close();
  });

  test("over the stake is BAD_INPUT; no chain is CHAIN_NOT_CONFIGURED, both with mode recovery", async () => {
    const { s } = await recovery();
    const over = await run(s, "closari_build_unstake", {
      account: OWNER,
      amount: "13.000000000000000001",
    });
    expect([sc(over).error?.code, sc(over).error?.details?.field, sc(over).mode]).toEqual([
      "BAD_INPUT",
      "amount",
      "recovery",
    ]);
    const all = await run(s, "closari_build_unstake", { account: OWNER, amount: "13" });
    expect(all.isError).toBeFalsy();
    await s.close();
    for (const mode of ["api", "auto"] as const) {
      const n = await connect(DOWN, { tools, cfg: { mode } });
      const r = await run(n, "closari_build_unstake", { account: OWNER, amount: "1" });
      expect(sc(r).error).toMatchObject({
        code: "CHAIN_NOT_CONFIGURED",
        message: MCP_MESSAGES.CHAIN_NOT_CONFIGURED,
      });
      expect(sc(r).mode).toBe("recovery");
      expect(n.calls.length).toBe(0);
      await n.close();
    }
  });
});

describe("closari_recovery_info (D34, §8b)", () => {
  test("the settleClose safety net says when settlement opens and ends, by the contract's own constants", () => {
    const net = SAFETY_NETS.find((e) => e.function.startsWith("settleClose("));
    expect(net?.when).toStartWith(
      `More than ${settlement.SETTLE_DELAY / 60} minutes (${settlement.SETTLE_DELAY} s) after the session close, until ${settlement.SETTLE_WINDOW / 3_600} hours (${settlement.SETTLE_WINDOW.toLocaleString("en-US")} s) after it`,
    );
  });

  test("recovery mode: no API check; the chain, its contracts, the scanned range, the exits and the safety nets", async () => {
    const { s } = await recovery();
    const r = await run(s, "closari_recovery_info", {});
    expect(r.isError).toBeFalsy();
    const x = sc(r);
    expect(x.mode).toBe("recovery");
    expect(x.data).toMatchObject({
      principle: RECOVERY_TEXT.principle,
      configuredMode: "recovery",
      effectiveMode: "recovery",
      why: RECOVERY_TEXT.modeRecovery,
      api: { checked: false, answers: null },
      chain: {
        configured: true,
        reachable: true,
        chainId: 31_337,
        contracts: { ...CONTRACTS },
        scanned: { fromBlock: "0", toBlock: "1000", markets: 3 },
      },
    });
    // For hours between the open and the result no exit from a market works: the tool says so.
    expect(x.data.notes).toContain(RECOVERY_TEXT.heldUntilResult);
    // The team funds the pool; whoever holds LP shares keeps every exit.
    expect(x.data.notes).toContain(RECOVERY_TEXT.poolExits);
    expect(RECOVERY_TEXT.poolExits).toStartWith(poolCopy.POOL_FUNDING);
    expect(x.data.exits).toEqual(JSON.parse(JSON.stringify(EXIT_TABLE)));
    expect(x.data.safetyNets).toEqual(JSON.parse(JSON.stringify(SAFETY_NETS)));
    for (const e of [...EXIT_TABLE, ...SAFETY_NETS]) {
      expect(e.whoMayCall.length).toBeGreaterThan(0);
      expect(e.when.length).toBeGreaterThan(0);
    }
    expect(EXIT_TABLE.map((e) => e.function.split("(")[0])).toEqual([
      "claim",
      "claimMany",
      "sell",
      "withdrawInstant",
      "requestWithdraw",
      "claimWithdrawal",
      "unstake",
    ]);
    expect(SAFETY_NETS.map((e) => e.function.split("(")[0])).toEqual([
      "settleClose",
      "voidExpired",
      "settleMarkets",
      "distribute",
      "sweep",
      "processQueue",
    ]);
    // The router credits what the fund holds and pays nothing by itself (FeeRouter.creditBounty, claimBounty).
    expect(SAFETY_NETS[0].whoMayCall).toContain(
      "credits the caller a close bounty as far as the bounty fund allows; the caller collects it with claimBounty",
    );
    expect("account" in x.data).toBe(false);
    expect(s.calls.length).toBe(0);
    expect(
      textOf(r).startsWith("[recovery mode] Configured mode recovery; in effect recovery"),
    ).toBe(true);
    await s.close();
  });

  test("with an account: what it can exit now", async () => {
    const { s } = await recovery({ pool: { owed: 1_000_000n } });
    const r = await run(s, "closari_recovery_info", { account: OWNER });
    const x = sc(r);
    expect(x.data.account).toEqual({
      account: OWNER,
      block: 1000,
      claimable: [{ market: M1, amount: "25000000" }],
      lp: {
        balance: (50n * LP).toString(),
        decimals: 6,
        owedWithdrawal: "1000000",
        instantAvailable: "95000000",
      },
      staking: {
        open: true,
        decimals: 18,
        mature: (9n * E18).toString(),
        pending: (4n * E18).toString(),
      },
    });
    expect(x.display).toMatchObject({
      claimable: [{ market: M1, amount: "25.00 USDC" }],
      lpOwed: "1.00 USDC",
      lpBalance: "50 LP shares",
      stakeMature: "9 CLSR",
      stakePending: "4 CLSR",
    });
    expect(textOf(r)).toContain(
      `${OWNER} can claim 25.00 USDC in 1 market, is owed 1.00 USDC by the pool, holds 50 LP shares and has 13 CLSR staked.`,
    );
    await s.close();
  });

  test("auto mode: one GET /v1/status with no retry; up means api, down means recovery with the reason", async () => {
    const up = chainSetup();
    const a = await connect([{ method: "GET", path: "/v1/status", body: env({}) }], {
      tools,
      chain: up.reader,
    });
    const r = await run(a, "closari_recovery_info", {});
    expect(sc(r).data).toMatchObject({
      configuredMode: "auto",
      effectiveMode: "api",
      why: RECOVERY_TEXT.modeAutoUp,
      api: { checked: true, answers: true },
    });
    expect(sc(r).mode).toBe("recovery");
    expect(a.calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual(["GET /v1/status"]);
    await a.close();
    const down = chainSetup();
    const d = await connect(DOWN, { tools, chain: down.reader });
    const r2 = await run(d, "closari_recovery_info", {});
    expect(sc(r2).data).toMatchObject({
      effectiveMode: "recovery",
      why: MODE_REASON_API_DOWN,
      api: { checked: true, answers: false, code: "API_UNREACHABLE" },
    });
    expect(d.calls.length).toBe(1); // no retry
    await d.close();
  });

  test("no chain: it still answers, with what to set; a chain that cannot be read is reported without its URL", async () => {
    const n = await connect([{ method: "GET", path: "/v1/status", body: env({}) }], {
      tools,
      cfg: { mode: "api" },
    });
    const r = await run(n, "closari_recovery_info", { account: OWNER });
    expect(r.isError).toBeFalsy();
    expect(sc(r).data).toMatchObject({
      configuredMode: "api",
      effectiveMode: "api",
      why: RECOVERY_TEXT.modeApi,
      chain: { configured: false },
      account: null,
    });
    // Every chain read of api mode: the chain-only tools, the LP decimals and the settlement check.
    expect(sc(r).data.why).toBe(
      "CLOSARI_MODE is api, so the chain is used only by the chain-only tools and, when it is configured, for the LP share decimals and to check a settlement record against the Chainlink feed",
    );
    expect(sc(r).nextSteps).toEqual([RECOVERY_TEXT.chainMissing]);
    expect(sc(r).mode).toBe("recovery");
    await n.close();
    const c = chainSetup();
    c.port.fail = downError;
    const s = await connect([], { tools, cfg: { mode: "recovery" }, chain: c.reader });
    const f = await run(s, "closari_recovery_info", {});
    expect(sc(f).data.chain).toEqual({
      configured: true,
      reachable: false,
      code: "CHAIN_UNAVAILABLE",
    });
    expect(sc(f).nextSteps).toEqual([RECOVERY_TEXT.chainDown]);
    expect(`${textOf(f)}${c.lines.join("")}`).not.toContain("secret");
    await s.close();
  });
});

describe("auto mode falls back only when the API is down", () => {
  const routesFor = (r: Partial<Route>): Route[] => [
    { method: "GET", path: `/v1/positions/${OWNER}`, ...r } as Route,
  ];
  for (const throws of ["network", "timeout"] as const)
    test(`${throws}: closari_get_positions runs on the chain`, async () => {
      const c = chainSetup();
      const s = await connect(routesFor({ throws }), { tools, chain: c.reader });
      const r = await run(s, "closari_get_positions", { account: OWNER });
      expect([sc(r).mode, sc(r).modeReason]).toEqual(["recovery", MODE_REASON_API_DOWN]);
      expect(textOf(r).startsWith(`[recovery mode] ${MODE_REASON_API_DOWN}. 1 open position`)).toBe(
        true,
      );
      await s.close();
    });
  for (const [status, code] of [
    [451, "GEO_BLOCKED"],
    [500, "INTERNAL"],
    [429, "RATE_LIMITED"],
  ] as const)
    test(`an API answer (${code}) is not a fallback: no chain read`, async () => {
      const c = chainSetup();
      const s = await connect(
        routesFor({ status, body: { error: { code, message: "Refused here." } } }),
        { tools, chain: c.reader },
      );
      const r = await run(s, "closari_get_positions", { account: OWNER });
      expect([sc(r).error?.code, sc(r).mode]).toEqual([code, "api"]);
      expect(c.port.readCalls.length).toBe(0);
      await s.close();
    });
  test("a sell falls back too; a buy falls back to RECOVERY_EXITS_ONLY", async () => {
    const c = chainSetup();
    const s = await connect(DOWN, { tools, chain: c.reader });
    const sell = await run(s, "closari_build_trade", {
      address: M2,
      owner: OWNER,
      outcome: 1,
      shares: "1",
      side: "sell",
    });
    expect([sell.isError ?? false, sc(sell).mode]).toEqual([false, "recovery"]);
    const buy = await run(s, "closari_build_trade", {
      address: M2,
      owner: OWNER,
      outcome: 1,
      shares: "1",
    });
    expect([sc(buy).error?.code, sc(buy).mode]).toEqual(["RECOVERY_EXITS_ONLY", "recovery"]);
    await s.close();
  });
});

describe("Task 11 fix round 1", () => {
  const pool = (extra: Record<string, unknown>): Route => ({
    method: "GET",
    path: "/v1/pool",
    body: env({ navInstant: "1000000000", totalSupply: (1_000n * LP).toString(), ...extra }),
  });
  const built: Route = {
    method: "POST",
    path: "/v1/pool/build",
    body: env({
      kind: "withdrawInstant",
      call: { to: CONTRACTS.pool, data: "0xabcdef01", value: "0" },
    }),
  };
  const instant = { owner: OWNER, shares: "10", kind: "instant" };

  test("item 2: the exit fee from limits as an object or as the contract's tuple gives the same minAssets", async () => {
    for (const limits of [{ exitFeeBps: 50 }, [200, 5_000, 50], ["200", "5000", "50"]]) {
      const s = await connect([pool({ decimals: 6, limits }), built], {
        tools,
        cfg: { mode: "api" },
      });
      const r = await run(s, "closari_build_lp_withdraw", instant);
      expect(r.isError).toBeFalsy();
      expect(s.calls[1]?.body).toMatchObject({ minAssets: "9900250" });
      await s.close();
    }
  });

  test("item 2: an unknown exit fee is never taken as zero: BAD_INPUT and no build", async () => {
    for (const extra of [
      {},
      { limits: {} },
      { limits: [200, 5_000] },
      { limits: { exitFeeBps: "x" } },
    ]) {
      const s = await connect([pool(extra), built], { tools, cfg: { mode: "api" } });
      const r = await run(s, "closari_build_lp_withdraw", instant);
      expect(sc(r).error).toMatchObject({
        code: "BAD_INPUT",
        details: { field: "minAssets", issue: RECOVERY_TEXT.minAssetsNeeded },
      });
      expect(s.calls.some((c) => c.method === "POST")).toBe(false);
      await s.close();
    }
  });

  test("item 1: API mode reads the LP decimals on chain when the chain is configured; else the API, else 6", async () => {
    const c = chainSetup();
    // The API says 9; the pool itself says 6, and the chain wins.
    const s = await connect([pool({ decimals: 9, limits: [200, 5_000, 50] }), built], {
      tools,
      cfg: { mode: "api" },
      chain: c.reader,
    });
    const r = await run(s, "closari_build_lp_withdraw", { ...instant, shares: "1.5" });
    expect(s.calls[1]?.body).toMatchObject({ shares: "1500000" });
    expect([sc(r).mode, sc(r).display?.decimals]).toEqual(["api", RECOVERY_TEXT.lpDecimalsChain]);
    await s.close();
    const a = await connect([pool({ decimals: 6, limits: [200, 5_000, 50] }), built], {
      tools,
      cfg: { mode: "api" },
    });
    const ra = await run(a, "closari_build_lp_withdraw", { ...instant, shares: "1.5" });
    expect(a.calls[1]?.body).toMatchObject({ shares: "1500000" });
    expect(sc(ra).display?.decimals).toBe(RECOVERY_TEXT.lpDecimalsApi);
    await a.close();
    expect(RECOVERY_TEXT.lpDecimalsDefault).not.toContain("18");
    expect(RECOVERY_TEXT.lpDecimalsDefault).toContain("6");
  });

  test("item 3: a sell whose quote or default floor is zero is refused", async () => {
    for (const [quote, args] of [
      [[1n, 0n], {}], // net 1: the 0.5% floor rounds to 0
      [[0n, 0n], {}], // nothing to receive
      [[5n, 5n], { minNet: "1" }], // net 0, even with a minimum given
    ] as const) {
      const { s, port, gasCalls } = await recovery();
      port.on(M2, "quoteSell", quote);
      const r = await run(s, "closari_build_trade", {
        address: M2,
        owner: OWNER,
        outcome: 1,
        shares: "0.000001",
        side: "sell",
        ...args,
      });
      expect(sc(r).error).toMatchObject({
        code: "BAD_INPUT",
        details: { field: "shares", issue: RECOVERY_TEXT.tooSmall },
      });
      expect(gasCalls.length).toBe(0);
      await s.close();
    }
  });

  test("item 3: an instant LP withdrawal whose quote or default floor is zero is refused, on chain and through the API", async () => {
    const { s } = await recovery();
    // 1 base unit: gross 1, fee 1 (rounded up), assets 0. 2 base units: assets 1, floor 0.
    for (const shares of ["0.000001", "0.000002"]) {
      const r = await run(s, "closari_build_lp_withdraw", {
        owner: OWNER,
        shares,
        kind: "instant",
      });
      expect(sc(r).error).toMatchObject({
        code: "BAD_INPUT",
        details: { field: "shares", issue: RECOVERY_TEXT.tooSmall },
      });
    }
    await s.close();
    const a = await connect([pool({ decimals: 6, limits: [200, 5_000, 50] }), built], {
      tools,
      cfg: { mode: "api" },
    });
    const r = await run(a, "closari_build_lp_withdraw", {
      owner: OWNER,
      shares: "0.000002",
      kind: "instant",
    });
    expect(sc(r).error?.details).toEqual({ field: "shares", issue: RECOVERY_TEXT.tooSmall });
    expect(a.calls.some((c) => c.method === "POST")).toBe(false);
    await a.close();
  });

  test("item 4: the fallback gas is 705,000 with the same rounding", async () => {
    const { s, port } = await recovery();
    port.gas = downError;
    const r = await run(s, "closari_build_trade", {
      address: M2,
      owner: OWNER,
      outcome: 1,
      shares: "1",
      side: "sell",
    });
    expect((sc(r).data as { direct: { gas: string } }).direct.gas).toBe("705000");
    await s.close();
  });

  test("item 5: no settled holdings: the summary says so", async () => {
    const { s, port } = await recovery();
    market(port, M1, { state: 1, claim: 25_000_000n, shares: [0n, 0n] });
    const r = await run(s, "closari_get_positions", { account: OWNER });
    expect(
      textOf(r).startsWith(
        "[recovery mode] 1 open position, 0 holdings in settled markets; 25.00 USDC claimable now in 1 market.",
      ),
    ).toBe(true);
    await s.close();
  });
});

describe("final review fixes", () => {
  test("item 9: a settled market with nothing claimable is labelled and not counted as a holding", async () => {
    const { s, port } = await recovery();
    // Claimed already: shares() is never cleared, claimable is 0.
    market(port, M1, { state: 1, claim: 0n, shares: [25_000_000n, 0n] });
    const r = await run(s, "closari_get_positions", { account: OWNER });
    const x = sc(r);
    expect((x.data.positions as unknown[]).length).toBe(2); // the data shape is kept
    expect(x.display?.positions).toMatchObject([
      { market: M1, state: "RESOLVED", claim: RECOVERY_TEXT.settledNothing },
      { market: M2, state: "TRADING" },
    ]);
    const shown = x.display?.positions as Record<string, unknown>[] | undefined;
    expect(shown?.[1]).not.toHaveProperty("claim");
    expect(RECOVERY_TEXT.settledNothing).toBe("nothing to claim (claimed or lost)");
    expect(
      textOf(r).startsWith(
        "[recovery mode] 1 open position, 0 holdings in settled markets; 0.00 USDC claimable now in 0 markets.",
      ),
    ).toBe(true);
    await s.close();
  });

  test("outcome labels: ABOVE and RANGE positions from the market's kind", async () => {
    const { s, port } = await recovery();
    market(port, M1, { state: 0, claim: 0n, shares: [1_000_000n, 2_000_000n], kind: 0 }); // ABOVE
    market(port, M2, {
      state: 0,
      claim: 0n,
      shares: [0n, 3_000_000n, 0n, 4_000_000n],
      kind: 1, // RANGE
    });
    port.logs.push(tradeLog(M3, 50n, OWNER));
    market(port, M3, { state: 0, claim: 0n, shares: [5_000_000n, 6_000_000n], kind: 0 }); // ABOVE
    const r = await run(s, "closari_get_positions", { account: OWNER });
    const shown = sc(r).display?.positions as Record<string, unknown>[] | undefined;
    const rows = (shown ?? []).map((p) => [p.market, p.outcome, p.outcomeLabel]);
    expect(rows).toEqual([
      [M1, 0, "no"],
      [M1, 1, "yes, above the strike"],
      [M2, 1, "bucket 1"],
      [M2, 3, "bucket 3"],
      [M3, 0, "no"],
      [M3, 1, "yes, above the strike"],
    ]);
    expect((sc(r).data.positions as { kind: string }[]).map((p) => p.kind)).toEqual([
      "ABOVE",
      "ABOVE",
      "RANGE",
      "RANGE",
      "ABOVE",
      "ABOVE",
    ]);
    await s.close();
  });

  test("an ABOVE sell from the chain shows the outcome label", async () => {
    const { s, port } = await recovery();
    market(port, M2, { state: 0, claim: 0n, shares: [0n, 7_000_000n], kind: 0 });
    const r = await run(s, "closari_build_trade", {
      address: M2,
      owner: OWNER,
      outcome: 1,
      shares: "1",
      side: "sell",
    });
    expect(sc(r).display?.outcomeLabel).toBe("yes, above the strike");
    expect(textOf(r)).toContain("of outcome 1 (yes, above the strike, direct)");
    await s.close();
  });

  test("item 8: a pool decimals() read that never answers falls back to the API's value within about 2 s", async () => {
    const c = chainSetup();
    c.port.on(CONTRACTS.pool, "decimals", () => new Promise(() => {}));
    const s = await connect(
      [
        {
          method: "GET",
          path: "/v1/pool",
          body: env({
            decimals: 6,
            navInstant: "1000000000",
            totalSupply: (1_000n * LP).toString(),
            limits: [200, 5_000, 50],
          }),
        },
        {
          method: "POST",
          path: "/v1/pool/build",
          body: env({
            kind: "withdrawInstant",
            call: { to: CONTRACTS.pool, data: "0xabcdef01", value: "0" },
          }),
        },
      ],
      { tools, cfg: { mode: "api" }, chain: c.reader },
    );
    const started = Date.now();
    const r = await run(s, "closari_build_lp_withdraw", {
      owner: OWNER,
      shares: "1.5",
      kind: "instant",
    });
    const ms = Date.now() - started;
    expect(r.isError).toBeFalsy();
    expect(sc(r).display?.decimals).toBe(RECOVERY_TEXT.lpDecimalsApi);
    expect(s.calls[1]?.body).toMatchObject({ shares: "1500000" });
    expect(ms).toBeGreaterThanOrEqual(LP_DECIMALS_TIMEOUT_MS - 100);
    expect(ms).toBeLessThan(LP_DECIMALS_TIMEOUT_MS + 1_500);
    await s.close();
  });

  test("I2: a buy while the breaker is open still asks the API and succeeds; a sell keeps the breaker", async () => {
    const c = chainSetup();
    const breaker = new ApiBreaker();
    const now = 1_800_000_000;
    breaker.open(now);
    const s = await connect(
      [
        { method: "POST", path: "/v1/trades/build", body: env(BUILD_EIP3009) },
        { method: "GET", path: `/v1/positions/${OWNER}`, throws: "network" },
      ],
      { tools, chain: c.reader, breaker, now: () => now + 10 },
    );
    const buy = await run(s, "closari_build_trade", {
      address: M2,
      owner: OWNER,
      outcome: 1,
      shares: "1",
    });
    expect(buy.isError).toBeFalsy();
    expect(sc(buy).mode).toBe("api");
    expect(s.calls.map((x) => `${x.method} ${x.url.pathname}`)).toEqual(["POST /v1/trades/build"]);
    const sell = await run(s, "closari_build_trade", {
      address: M2,
      owner: OWNER,
      outcome: 1,
      shares: "1",
      side: "sell",
    });
    expect([sell.isError ?? false, sc(sell).mode, sc(sell).modeReason]).toEqual([
      false,
      "recovery",
      MODE_REASON_API_DOWN_RECENT,
    ]);
    expect(s.calls.length).toBe(1); // the sell skipped the API
    await s.close();
  });

  test("I2: a buy whose own API attempt is down is RECOVERY_EXITS_ONLY, breaker open or not", async () => {
    const c = chainSetup();
    const breaker = new ApiBreaker();
    const now = 1_800_000_000;
    breaker.open(now);
    const s = await connect(DOWN, { tools, chain: c.reader, breaker, now: () => now + 10 });
    const buy = await run(s, "closari_build_trade", {
      address: M2,
      owner: OWNER,
      outcome: 1,
      shares: "1",
    });
    expect([sc(buy).error?.code, sc(buy).mode, sc(buy).modeReason]).toEqual([
      "RECOVERY_EXITS_ONLY",
      "recovery",
      MODE_REASON_API_DOWN,
    ]);
    expect(s.calls.map((x) => x.url.pathname)).toEqual(["/v1/trades/build"]);
    await s.close();
  });
});

describe("D35: every result in this file carried a mode", () => {
  test("no result without mode", () => {
    expect(seen.length).toBeGreaterThan(30);
    for (const x of seen) expect(["api", "recovery"]).toContain(x.mode as string);
  });
});
