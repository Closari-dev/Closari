import { afterAll, describe, expect, test } from "bun:test";
import { clsrStakingAbi, iLMSRMarketAbi } from "@closari/core";
import {
  type Address,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  encodeErrorResult,
  getAbiItem,
  pad,
  RpcRequestError,
  toEventSelector,
} from "viem";
import { ApiFailure } from "../../src/api/client.ts";
import { chainFailure, viemPort } from "../../src/chain/port.ts";
import { ChainReader, instantWithdrawQuote, type PoolView } from "../../src/chain/reader.ts";
import { CHAIN_REVERTED, MCP_MESSAGES } from "../../src/copy.ts";
import {
  addr,
  CONTRACTS,
  covers,
  dayListedLog,
  downError,
  FACTORY,
  FakeChain,
  SECRET_RPC,
  tradeLog,
} from "../chain-fake.ts";

const OWNER = addr(0xa1);
const OTHER = addr(0xa2);
const M1 = addr(0x101);
const M2 = addr(0x102);
const M3 = addr(0x103);
const SPOOF = addr(0xbad);
const TRADE_TOPIC = toEventSelector(getAbiItem({ abi: iLMSRMarketAbi, name: "Trade" }));

function setup(start = 10n, o: ConstructorParameters<typeof ChainReader>[4] = {}) {
  const port = new FakeChain().withContracts();
  const lines: string[] = [];
  const log = (level: string, msg: string, f: Record<string, unknown> = {}) => {
    lines.push(
      JSON.stringify({ level, msg, ...f }, (_k, v) => (typeof v === "bigint" ? `${v}` : v)),
    );
  };
  const reader = new ChainReader(port, FACTORY, start, log, { sleep: async () => {}, ...o });
  return { port, reader, lines };
}
const dayCalls = (p: FakeChain) =>
  p.okLogCalls.filter((q) => q.address?.[0] === FACTORY && q.topic1 === undefined);
const tradeCalls = (p: FakeChain) => p.okLogCalls.filter((q) => q.topic1 !== undefined);

async function failure(p: Promise<unknown>): Promise<ApiFailure> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ApiFailure) return e;
    throw e;
  }
  throw new Error("expected a failure");
}

/** A market answering config/state/shares/claimable; records nothing itself (the fake records calls). */
function market(p: FakeChain, m: Address, o: { n?: number; state?: number; claim?: bigint } = {}) {
  const n = o.n ?? 2;
  p.on(m, "config", {
    token: addr(0x70),
    dayId: 20_000,
    kind: 0,
    n,
    edges: [],
    createdTs: 1n,
    openTs: 2n,
    haltTs: 1_800_000_600n,
    closeTs: 1_800_001_200n,
    multiplierSnapshot: 10n ** 18n,
    bWad: 10n ** 18n,
    budget: 10n ** 9n,
    priorWad: Array(n).fill(10n ** 18n / BigInt(n)),
    baseFeeBps: 100,
    rampMaxBps: 200,
  });
  p.on(m, "state", o.state ?? 0);
  p.on(m, "shares", (args: readonly unknown[]) => (args[1] === 0 ? 7n * 10n ** 6n : 0n));
  p.on(m, "claimable", o.claim ?? 0n);
}

describe("ChainReader: discovery (D33)", () => {
  test("contracts() is discoverAll over the port, read once", async () => {
    const { port, reader } = setup();
    expect(await reader.contracts()).toEqual({ ...CONTRACTS });
    const n = port.readCalls.length;
    expect(n).toBe(8); // six factory reads, USDC and CLSR (the oracle has no pyth() since M8s)
    await reader.contracts();
    expect(port.readCalls.length).toBe(n);
  });

  test("without a staking contract there is no CLSR and no stake; when it is deployed the next call sees it", async () => {
    const { port, reader } = setup();
    port.empty.add(CONTRACTS.staking);
    port.on(CONTRACTS.staking, "token", () => expect.unreachable());
    expect(await reader.contracts()).toEqual({ ...CONTRACTS, clsr: null });
    expect(await reader.staking(OWNER)).toBeNull();
    const n = port.readCalls.length;
    await reader.contracts();
    expect(port.readCalls.length).toBe(n);
    // An RPC that fails says nothing about it.
    port.fail = () => new Error("no answer");
    await expect(reader.contracts()).rejects.toThrow();
    port.fail = null;
    port.empty.clear();
    port.on(CONTRACTS.staking, "token", CONTRACTS.clsr);
    port.on(CONTRACTS.staking, "matureOf", 9n);
    port.on(CONTRACTS.staking, "pendingOf", [4n, 1_700_000_000n]);
    port.on(CONTRACTS.clsr, "decimals", 18);
    expect(await reader.contracts()).toEqual({ ...CONTRACTS });
    expect(await reader.staking(OWNER)).toMatchObject({ mature: 9n, pending: 4n });
    const codes = port.codeCalls;
    await reader.contracts();
    expect(port.codeCalls).toBe(codes);
  });

  test("markets(): DayListed scanned with the adaptive pager across several pages", async () => {
    const { port, reader } = setup(10n);
    port.maxSpan = 300n;
    port.logs.push(
      dayListedLog(20n, [M1]),
      dayListedLog(500n, [M2]),
      dayListedLog(990n, [M3]),
      dayListedLog(995n, [SPOOF], { factory: addr(0xfb) }), // another contract's event: not the factory
    );
    const markets = await reader.markets();
    expect([...markets].sort()).toEqual([M1, M2, M3].sort());
    const ok = dayCalls(port);
    expect(ok.length).toBeGreaterThan(1);
    expect(covers(ok, 10n, 1_000n)).toBe(true);
    for (const q of ok) expect(q.toBlock - q.fromBlock + 1n).toBeLessThanOrEqual(300n);
    expect(port.logCalls.length).toBeGreaterThan(ok.length); // wide pages were refused and halved
    expect(reader.scanned()).toEqual({ fromBlock: 10n, toBlock: 1_000n, markets: 3 });
  });

  test("markets() is cached; later calls scan only the new range", async () => {
    const { port, reader } = setup(10n);
    port.logs.push(dayListedLog(20n, [M1]));
    expect([...(await reader.markets())]).toEqual([M1]);
    const before = port.logCalls.length;
    expect([...(await reader.markets())]).toEqual([M1]);
    expect(port.logCalls.length).toBe(before); // same head: nothing to scan
    port.head = { number: 1_500n, timestamp: port.head.timestamp + 60 };
    port.logs.push(dayListedLog(1_200n, [M2]));
    expect([...(await reader.markets())].sort()).toEqual([M1, M2].sort());
    const later = port.logCalls.slice(before);
    expect(later.length).toBeGreaterThan(0);
    for (const q of later) expect(q.fromBlock).toBeGreaterThanOrEqual(1_001n);
    expect(covers(later, 1_001n, 1_500n)).toBe(true);
    expect(await reader.isMarket(M2)).toBe(true);
    expect(await reader.isMarket(SPOOF)).toBe(false);
  });

  test("a start block after the head scans nothing", async () => {
    const { port, reader } = setup(5_000n);
    expect((await reader.markets()).size).toBe(0);
    expect(port.logCalls.length).toBe(0);
    expect(reader.scanned()).toEqual({ fromBlock: 5_000n, toBlock: null, markets: 0 });
  });
});

describe("ChainReader: an account's markets (D33, M5a D10)", () => {
  test("Trade logs by owner topic, of the listed markets; a spoofed log from an unknown address is dropped", async () => {
    const { port, reader } = setup(10n);
    port.logs.push(
      dayListedLog(20n, [M1, M2]),
      tradeLog(M1, 30n, OWNER),
      tradeLog(M1, 31n, OWNER, 1),
      tradeLog(M2, 400n, OWNER),
      tradeLog(SPOOF, 410n, OWNER), // Trade-shaped, but not a Closari market
      tradeLog(M3, 420n, OTHER), // someone else's
    );
    expect((await reader.accountMarkets(OWNER)).sort()).toEqual([M1, M2].sort());
    const t = tradeCalls(port);
    expect(t.length).toBeGreaterThan(0);
    for (const q of t) {
      expect(q.address).toEqual([M1, M2]);
      expect(q.topic1).toBe(pad(OWNER.toLowerCase() as `0x${string}`, { size: 32 }));
      expect(q.events.map((e) => toEventSelector(e))).toEqual([TRADE_TOPIC]);
    }
    expect(covers(t, 10n, 1_000n)).toBe(true);
  });

  test("a market listed in the same range as the trade is kept; account scans are incremental", async () => {
    const { port, reader } = setup(10n);
    port.logs.push(dayListedLog(20n, [M1]), tradeLog(M1, 30n, OWNER));
    expect(await reader.accountMarkets(OWNER)).toEqual([M1]);
    port.head = { number: 2_000n, timestamp: port.head.timestamp };
    port.logs.push(dayListedLog(1_500n, [M2]), tradeLog(M2, 1_600n, OWNER));
    const before = tradeCalls(port).length;
    expect((await reader.accountMarkets(OWNER)).sort()).toEqual([M1, M2].sort());
    const later = tradeCalls(port).slice(before);
    expect(covers(later, 1_001n, 2_000n)).toBe(true);
  });
});

describe("ChainReader: requests for logs that public RPCs take", () => {
  test("no request goes out without an address, not even before anything is listed", async () => {
    const { port, reader } = setup(10n);
    expect(await reader.accountMarkets(OWNER)).toEqual([]);
    expect(tradeCalls(port)).toEqual([]);
    port.head = { number: 2_000n, timestamp: port.head.timestamp };
    port.logs.push(dayListedLog(1_500n, [M1]), tradeLog(M1, 1_600n, OWNER));
    expect(await reader.accountMarkets(OWNER)).toEqual([M1]);
    expect(port.logCalls.every((q) => q.address?.length)).toBe(true);
  });

  test("many markets are asked for ten at a time, and those that closed long ago not again", async () => {
    const { port, reader } = setup(10n);
    const many = Array.from({ length: 23 }, (_, i) => addr(0x9000 + i));
    port.logs.push(dayListedLog(20n, many), tradeLog(many[22] as Address, 30n, OWNER));
    expect(await reader.accountMarkets(OWNER)).toEqual([many[22] as Address]);
    expect(tradeCalls(port).map((q) => q.address?.length)).toEqual([10, 10, 3]);
    const before = tradeCalls(port).length;
    port.head = { number: 5_000_000n, timestamp: port.head.timestamp };
    await reader.accountMarkets(OWNER);
    const first = tradeCalls(port).length;
    expect(first).toBeGreaterThan(before);
    port.head = { number: 5_000_100n, timestamp: port.head.timestamp };
    expect(await reader.accountMarkets(OWNER)).toEqual([many[22] as Address]);
    expect(tradeCalls(port).length).toBe(first);
  });
});

describe("ChainReader: state at one pinned block (D33)", () => {
  test("position(): config, state, shares(i) for i < n and claimable, all at the head block", async () => {
    const { port, reader } = setup();
    market(port, M1, { n: 3, claim: 25n * 10n ** 6n });
    port.advance = 5n; // the head moves on every getBlock
    const p = await reader.position(OWNER, M1);
    expect(p.market).toBe(M1);
    expect(p.block).toBe(1_000n);
    expect(p.timestamp).toBe(1_800_000_000);
    expect(p.config.n).toBe(3);
    expect(p.config.haltTs).toBe(1_800_000_600n);
    expect([p.state, p.stateName, p.kindName]).toEqual([0, "TRADING", "ABOVE"]);
    expect(p.shares).toEqual([7n * 10n ** 6n, 0n, 0n]);
    expect(p.claimable).toBe(25n * 10n ** 6n);
    const calls = port.readCalls.filter((c) => c.address === M1);
    expect(calls.map((c) => c.functionName).sort()).toEqual(
      ["claimable", "config", "shares", "shares", "shares", "state"].sort(),
    );
    expect(new Set(calls.map((c) => c.blockNumber))).toEqual(new Set([1_000n]));
    expect(calls.filter((c) => c.functionName === "shares").map((c) => (c.args ?? [])[1])).toEqual([
      0, 1, 2,
    ]);
  });

  test("positions(): every market of the account at one block", async () => {
    const { port, reader } = setup(10n);
    port.logs.push(dayListedLog(20n, [M1, M2]), tradeLog(M1, 30n, OWNER), tradeLog(M2, 31n, OWNER));
    market(port, M1);
    market(port, M2, { state: 2, claim: 3n });
    port.advance = 7n;
    const { head, positions: ps } = await reader.positions(OWNER);
    expect(head.number).toBe(1_000n);
    expect(ps.map((p) => p.market).sort()).toEqual([M1, M2].sort());
    expect(new Set(ps.map((p) => p.block)).size).toBe(1);
    const reads = port.readCalls.filter((c) => c.address === M1 || c.address === M2);
    expect(new Set(reads.map((c) => c.blockNumber)).size).toBe(1);
    expect(ps.find((p) => p.market === M2)?.stateName).toBe("VOIDED");
  });

  test("pool() and staking() at one block", async () => {
    const { port, reader } = setup();
    port.on(CONTRACTS.pool, "balanceOf", 5n * 10n ** 6n);
    port.on(CONTRACTS.pool, "decimals", 6);
    port.on(CONTRACTS.pool, "owedWithdrawal", 2n * 10n ** 6n);
    port.on(CONTRACTS.pool, "navInstant", 1_000n * 10n ** 6n);
    port.on(CONTRACTS.pool, "totalSupply", 1_000n * 10n ** 6n);
    port.on(CONTRACTS.pool, "freeCash", 100n * 10n ** 6n);
    port.on(CONTRACTS.pool, "queuedAssetsEstimate", 95n * 10n ** 6n);
    port.on(CONTRACTS.pool, "limits", [200, 5_000, 50]);
    port.on(CONTRACTS.pool, "tradedLiveMarkets", 2n);
    port.on(CONTRACTS.pool, "maturedQueuePending", true);
    port.on(CONTRACTS.staking, "matureOf", 9n);
    port.on(CONTRACTS.staking, "pendingOf", [4n, 1_700_000_000n]);
    port.on(CONTRACTS.clsr, "decimals", 18);
    port.advance = 3n;
    expect(await reader.pool(OWNER)).toEqual({
      pool: CONTRACTS.pool,
      block: 1_000n,
      balance: 5n * 10n ** 6n,
      decimals: 6,
      owedWithdrawal: 2n * 10n ** 6n,
      navInstant: 1_000n * 10n ** 6n,
      totalSupply: 1_000n * 10n ** 6n,
      freeCash: 100n * 10n ** 6n,
      queuedAssetsEstimate: 95n * 10n ** 6n,
      instantAvailable: 5n * 10n ** 6n,
      exitFeeBps: 50,
      tradedLiveMarkets: 2n,
      maturedQueuePending: true,
    });
    const s = await reader.staking(OWNER);
    expect(s).toEqual({
      staking: CONTRACTS.staking,
      token: CONTRACTS.clsr,
      block: 1_003n,
      decimals: 18,
      mature: 9n,
      pending: 4n,
      pendingSince: 1_700_000_000,
    });
    const poolReads = port.readCalls.filter((c) => c.address === CONTRACTS.pool && c.blockNumber);
    expect(new Set(poolReads.map((c) => c.blockNumber))).toEqual(new Set([1_000n]));
    expect(poolReads.find((c) => c.functionName === "owedWithdrawal")?.args?.[0]).toBe(OWNER);
  });

  test("quoteSell() and estimateGas() for the exit builders", async () => {
    const { port, reader } = setup();
    port.on(M1, "quoteSell", [900_000n, 10_000n]);
    expect(await reader.quoteSell(M1, 1, 10n ** 6n, OWNER, 1_000n)).toEqual({
      gross: 900_000n,
      fee: 10_000n,
    });
    const q = port.readCalls.find((c) => c.functionName === "quoteSell");
    expect(q?.args).toEqual([1, 10n ** 6n, OWNER]);
    expect(q?.blockNumber).toBe(1_000n);
    port.gas = 123_456n;
    expect(await reader.estimateGas({ from: OWNER, to: M1, data: "0x1234" })).toBe(123_456n);
    expect(await reader.chainId()).toBe(31_337);
    expect(await reader.head()).toEqual({ number: 1_000n, timestamp: 1_800_000_000 });
  });
});

describe("chain errors (D33): fixed codes, never the error text or the URL", () => {
  test("a transport failure is CHAIN_UNAVAILABLE in every reader method", async () => {
    const { port, reader, lines } = setup();
    market(port, M1);
    port.fail = downError;
    const checks: Promise<unknown>[] = [
      reader.contracts(),
      reader.markets(),
      reader.accountMarkets(OWNER),
      reader.position(OWNER, M1),
      reader.pool(OWNER),
      reader.staking(OWNER),
      reader.head(),
      reader.chainId(),
      reader.quoteSell(M1, 0, 1n, OWNER),
      reader.estimateGas({ from: OWNER, to: M1, data: "0x" }),
    ];
    for (const c of checks) {
      const f = await failure(c);
      expect(f.code).toBe("CHAIN_UNAVAILABLE");
      expect(f.message).toBe(MCP_MESSAGES.CHAIN_UNAVAILABLE);
      expect(f.details).toBeUndefined();
      const all = `${f.message} ${f.stack ?? ""} ${JSON.stringify(f)}`;
      expect(all).not.toContain("secret");
      expect(all).not.toContain("rpc.example");
    }
    expect(lines.join("\n")).not.toContain("secret");
  });

  test("a scan that keeps failing at one block is CHAIN_UNAVAILABLE; the logs hold no URL", async () => {
    const { port, reader, lines } = setup(10n);
    port.maxSpan = 0n; // every page refused, down to one block
    const f = await failure(reader.markets());
    expect(f.code).toBe("CHAIN_UNAVAILABLE");
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toContain("secret");
    expect(lines.join("\n")).not.toContain("rpc.example");
  });

  test("a contract revert is SIMULATION_REVERTED with only its decoded name", async () => {
    const { port, reader } = setup();
    port.on(M1, "quoteSell", () => {
      throw new ContractFunctionExecutionError(
        new ContractFunctionRevertedError({
          abi: iLMSRMarketAbi,
          data: encodeErrorResult({ abi: iLMSRMarketAbi, errorName: "Halted" }),
          functionName: "quoteSell",
        }),
        { abi: iLMSRMarketAbi, functionName: "quoteSell", contractAddress: M1, args: [] },
      );
    });
    const f = await failure(reader.quoteSell(M1, 0, 1n, OWNER));
    expect(f.code).toBe("SIMULATION_REVERTED");
    expect(f.details).toEqual({ error: "Halted", absent: true });
    expect(f.message).toBe(CHAIN_REVERTED);
  });

  test("a raw JSON-RPC revert (estimateGas) is decoded; a bare one is CHAIN_UNAVAILABLE", () => {
    const raw = (data?: `0x${string}`) =>
      new RpcRequestError({
        body: { method: "eth_estimateGas" },
        error: { code: 3, message: "execution reverted", ...(data ? { data } : {}) },
        url: SECRET_RPC,
      });
    const named = chainFailure(
      raw(encodeErrorResult({ abi: iLMSRMarketAbi, errorName: "Expired" })),
    );
    // A raw JSON-RPC error is not one of viem's contract-revert classes: never read as an absent round.
    expect([named.code, named.details]).toEqual([
      "SIMULATION_REVERTED",
      { error: "Expired", absent: false },
    ]);
    expect(chainFailure(raw()).code).toBe("CHAIN_UNAVAILABLE");
    const kept = new ApiFailure("BAD_INPUT", "x", 0);
    expect(chainFailure(kept)).toBe(kept);
    expect(chainFailure(new Error(SECRET_RPC)).message).toBe(MCP_MESSAGES.CHAIN_UNAVAILABLE);
  });
});

// viemPort against a local JSON-RPC stand-in (test port 18840) whose URL holds a secret-looking path.
const PORT = 18_840;
const rpcCalls: { method: string; params: unknown[] }[] = [];
let rpcMode: "ok" | "down" = "ok";
const HALTED = encodeErrorResult({ abi: iLMSRMarketAbi, errorName: "Halted" });
/** What the node answers to eth_call and, when it is not the default, to eth_estimateGas. */
const REVERTS = { code: 3, message: "execution reverted", data: HALTED as string | undefined };
let callError = REVERTS;
const rpc = Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  async fetch(req) {
    if (rpcMode === "down") return new Response("upstream rpc-secret-key failed", { status: 500 });
    const body = (await req.json()) as
      | { id: number; method: string; params: unknown[] }
      | { id: number; method: string; params: unknown[] }[];
    const one = (b: { id: number; method: string; params: unknown[] }) => {
      rpcCalls.push({ method: b.method, params: b.params });
      const ok = (result: unknown) => ({ jsonrpc: "2.0", id: b.id, result });
      const err = (code: number, message: string, data?: string) => ({
        jsonrpc: "2.0",
        id: b.id,
        error: { code, message, ...(data ? { data } : {}) },
      });
      switch (b.method) {
        case "eth_chainId":
          return ok("0x7a69");
        case "eth_blockNumber":
          return ok("0x3e8");
        case "eth_getBlockByNumber":
          return ok({ number: "0x3e8", timestamp: "0x6b49d200", hash: pad("0x01", { size: 32 }) });
        case "eth_call":
          return err(callError.code, callError.message, callError.data);
        case "eth_estimateGas":
          return callError === REVERTS
            ? ok("0x5208")
            : err(callError.code, callError.message, callError.data);
        case "eth_getLogs": {
          const p = b.params[0] as { fromBlock: string; toBlock: string; topics: unknown[] };
          if (BigInt(p.toBlock) - BigInt(p.fromBlock) + 1n > 100n)
            return err(-32005, "query returned more than 10000 results");
          // One day is listed, in block 700.
          if (p.topics.length > 1 || BigInt(p.fromBlock) > 700n || BigInt(p.toBlock) < 700n)
            return ok([]);
          const { address, topics, data } = dayListedLog(700n, [M1]);
          return ok([
            {
              address,
              topics,
              data,
              blockNumber: "0x2bc",
              logIndex: "0x0",
              transactionIndex: "0x0",
            },
          ]);
        }
        default:
          return err(-32601, "method not found");
      }
    };
    return Response.json(Array.isArray(body) ? body.map(one) : one(body));
  },
});
afterAll(() => rpc.stop(true));

describe("viemPort (a real viem client against a local stand-in)", () => {
  const url = `http://127.0.0.1:${PORT}/v2/rpc-secret-key`;
  const both = async (e: typeof callError) => {
    rpcMode = "ok";
    callError = e;
    try {
      const port = viemPort(url, { timeoutMs: 2_000 });
      return [
        await failure(port.read({ address: M1, abi: iLMSRMarketAbi, functionName: "state" })),
        await failure(port.estimateGas({ from: OWNER, to: M1, data: "0x" })),
      ].map((f) => [f.code, f.details?.error]);
    } finally {
      callError = REVERTS;
      rpcCalls.length = 0;
    }
  };
  test.each(["Internal error", "header not found", "gas required exceeds allowance (50000000)"])(
    "a node's internal error (-32603, %s) is CHAIN_UNAVAILABLE, not a revert",
    async (message) => {
      const down = ["CHAIN_UNAVAILABLE", undefined];
      expect(await both({ code: -32603, message, data: undefined })).toEqual([down, down]);
    },
  );
  test("a revert whose data comes under -32603 is still the contract's answer", async () => {
    const halted = ["SIMULATION_REVERTED", "Halted"];
    expect(await both({ code: -32603, message: "execution reverted", data: HALTED })).toEqual([
      halted,
      halted,
    ]);
  });
  test("reads, head, gas and chain id; reverts decode; outages are CHAIN_UNAVAILABLE without the URL", async () => {
    rpcMode = "ok";
    const port = viemPort(url, { timeoutMs: 2_000 });
    expect(await port.chainId()).toBe(31_337);
    expect(await port.getBlock()).toEqual({ number: 1_000n, timestamp: 1_800_000_000 });
    expect(await port.estimateGas({ from: OWNER, to: M1, data: "0x" })).toBe(21_000n);
    const rev = await failure(
      port.read({ address: M1, abi: iLMSRMarketAbi, functionName: "state", blockNumber: 999n }),
    );
    expect([rev.code, rev.details]).toEqual([
      "SIMULATION_REVERTED",
      { error: "Halted", absent: true },
    ]);
    const call = rpcCalls.find((c) => c.method === "eth_call");
    expect(call?.params[1]).toBe("0x3e7");
    rpcMode = "down";
    const down = await failure(port.chainId());
    expect(down.code).toBe("CHAIN_UNAVAILABLE");
    expect(`${down.message} ${JSON.stringify(down)}`).not.toContain("secret");
    rpcMode = "ok";
  });

  test("getLogs sends the owner topic; the reader pages through a refusing RPC", async () => {
    rpcMode = "ok";
    rpcCalls.length = 0;
    const reader = new ChainReader(viemPort(url, { timeoutMs: 2_000 }), FACTORY, 600n, () => {}, {
      sleep: async () => {},
    });
    expect([...(await reader.markets())]).toEqual([M1]);
    expect(await reader.accountMarkets(OWNER)).toEqual([]);
    const logs = rpcCalls.filter((c) => c.method === "eth_getLogs");
    type P = { topics: unknown[]; address?: unknown };
    const owner = logs.map((c) => c.params[0] as P).find((p) => p.topics.length === 2);
    expect(owner).toBeDefined();
    expect(owner?.topics[1]).toBe(pad(OWNER.toLowerCase() as `0x${string}`, { size: 32 }));
    expect(owner?.address).toEqual([M1]);
    expect(logs.length).toBeGreaterThan(2); // the 401-block range was refused and paged
    expect(reader.scanned().toBlock).toBe(1_000n);
  });
});

describe("fix round 1: pool state for LP withdrawals (item 3)", () => {
  const view = (o: Partial<PoolView> = {}): PoolView => ({
    pool: CONTRACTS.pool,
    block: 1n,
    balance: 0n,
    decimals: 6,
    owedWithdrawal: 0n,
    navInstant: 1_000n * 10n ** 6n,
    totalSupply: 1_000n * 10n ** 6n,
    freeCash: 100n * 10n ** 6n,
    queuedAssetsEstimate: 0n,
    instantAvailable: 100n * 10n ** 6n,
    exitFeeBps: 50,
    tradedLiveMarkets: 0n,
    maturedQueuePending: false,
    ...o,
  });
  test("instantWithdrawQuote mirrors HousePool.withdrawInstant: floor gross, fee rounded up, free cash after the queue", () => {
    // 10 shares of 1,000 at a NAV of 1,000 USDC: gross 10 USDC, fee 0.5% rounded up = 0.05, assets 9.95.
    expect(instantWithdrawQuote(view(), 10n * 10n ** 6n)).toEqual({
      gross: 10_000_000n,
      fee: 50_000n,
      assets: 9_950_000n,
      fits: true,
    });
    // An odd gross rounds the fee up: 3 base units of gross at 50 bps is a fee of 1.
    expect(instantWithdrawQuote(view(), 3n)).toEqual({
      gross: 3n,
      fee: 1n,
      assets: 2n,
      fits: true,
    });
    // Queued withdrawals rank ahead: only freeCash − queuedAssetsEstimate is open to instant exits.
    expect(instantWithdrawQuote(view({ instantAvailable: 9_949_999n }), 10n * 10n ** 6n).fits).toBe(
      false,
    );
    expect(instantWithdrawQuote(view({ totalSupply: 0n }), 1n)).toEqual({
      gross: 0n,
      fee: 0n,
      assets: 0n,
      fits: false,
    });
  });
  test("instantAvailable is zero when the queue estimate is above free cash", async () => {
    const { port, reader } = setup();
    for (const [fn, v] of Object.entries({
      balanceOf: 0n,
      decimals: 6,
      owedWithdrawal: 0n,
      navInstant: 1n,
      totalSupply: 1n,
      freeCash: 5n,
      queuedAssetsEstimate: 9n,
      limits: [200, 5_000, 0],
      tradedLiveMarkets: 0n,
      maturedQueuePending: false,
    }))
      port.on(CONTRACTS.pool, fn, v);
    expect((await reader.pool(OWNER)).instantAvailable).toBe(0n);
  });
  test("read(): a generic read pinned to a block, errors mapped", async () => {
    const { port, reader } = setup();
    port.on(CONTRACTS.staking, "matureOf", 9n);
    const head = await reader.head();
    expect(
      await reader.read<bigint>(
        {
          address: CONTRACTS.staking,
          abi: clsrStakingAbi,
          functionName: "matureOf",
          args: [OWNER],
        },
        head,
      ),
    ).toBe(9n);
    expect(port.readCalls.at(-1)?.blockNumber).toBe(1_000n);
    await reader.read({ address: M1, abi: iLMSRMarketAbi, functionName: "x" }, 77n).catch(() => {});
    expect(port.readCalls.at(-1)?.blockNumber).toBe(77n);
    port.fail = downError;
    const f = await failure(
      reader.read(
        { address: CONTRACTS.staking, abi: clsrStakingAbi, functionName: "matureOf" },
        5n,
      ),
    );
    expect(f.code).toBe("CHAIN_UNAVAILABLE");
  });
});

describe("fix round 1: bounded reads (item 4)", () => {
  test("positions() over many markets keeps at most 8 reads in flight", async () => {
    const { port, reader } = setup(10n);
    const ms = [M1, M2, M3, addr(0x104), addr(0x105), addr(0x106)];
    port.logs.push(dayListedLog(20n, ms), ...ms.map((m, i) => tradeLog(m, 30n + BigInt(i), OWNER)));
    for (const m of ms) market(port, m, { n: 4 });
    port.readDelayMs = 3;
    const { positions } = await reader.positions(OWNER);
    expect(positions.length).toBe(6);
    expect(port.readCalls.filter((c) => ms.includes(c.address)).length).toBe(6 * 7);
    expect(port.maxInFlight).toBeLessThanOrEqual(8);
    expect(port.maxInFlight).toBeGreaterThan(1);
  });
  test("the limit is an option", async () => {
    const { port, reader } = setup(10n, { maxInFlight: 2 });
    port.logs.push(dayListedLog(20n, [M1, M2]), tradeLog(M1, 30n, OWNER), tradeLog(M2, 31n, OWNER));
    market(port, M1, { n: 4 });
    market(port, M2, { n: 4 });
    port.readDelayMs = 2;
    await reader.positions(OWNER);
    expect(port.maxInFlight).toBe(2);
  });
});

describe("fix round 1: markets past the pinned head are skipped (item 5)", () => {
  test("a lagging head leaves out a market first seen after it, instead of failing", async () => {
    const { port, reader } = setup(10n);
    port.head = { number: 2_000n, timestamp: port.head.timestamp };
    port.logs.push(
      dayListedLog(20n, [M1]),
      tradeLog(M1, 30n, OWNER),
      dayListedLog(1_400n, [M2]),
      tradeLog(M2, 1_500n, OWNER),
    );
    market(port, M1);
    market(port, M2);
    expect((await reader.accountMarkets(OWNER)).sort()).toEqual([M1, M2].sort());
    // Another RPC node behind the last one: head 1,000.
    port.head = { number: 1_000n, timestamp: port.head.timestamp };
    const { head, positions } = await reader.positions(OWNER);
    expect(head.number).toBe(1_000n);
    expect(positions.map((p) => p.market)).toEqual([M1]);
    expect(port.readCalls.some((c) => c.address === M2)).toBe(false);
    expect(await reader.accountMarkets(OWNER, { number: 1_499n, timestamp: 0 })).toEqual([M1]);
    expect((await reader.accountMarkets(OWNER, { number: 1_500n, timestamp: 0 })).sort()).toEqual(
      [M1, M2].sort(),
    );
  });
});

describe("fix round 1: bounded hangs (item 6)", () => {
  test("three timeouts in a row give CHAIN_UNAVAILABLE; the span is reset", async () => {
    const { port, reader, lines } = setup(0n, { pageTimeoutMs: 20, scanDeadlineMs: 10_000 });
    port.head = { number: 100_000n, timestamp: port.head.timestamp };
    port.hangLogs = true;
    const started = Date.now();
    const f = await failure(reader.markets());
    expect(f.code).toBe("CHAIN_UNAVAILABLE");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(port.logCalls.length).toBe(3);
    expect(lines.join("\n")).not.toContain("secret");
    // The RPC answers again: the scan resumes at the pager's default span, not the halved one.
    port.hangLogs = false;
    const before = port.logCalls.length;
    await reader.markets();
    const next = port.logCalls[before];
    expect(next?.fromBlock).toBe(0n);
    expect((next?.toBlock ?? 0n) - (next?.fromBlock ?? 0n) + 1n).toBe(2_000n);
  });
  test("the scan deadline gives CHAIN_UNAVAILABLE and releases the lock", async () => {
    const { port, reader } = setup(0n, { pageTimeoutMs: 5_000, scanDeadlineMs: 50 });
    port.hangLogs = true;
    const started = Date.now();
    expect((await failure(reader.markets())).code).toBe("CHAIN_UNAVAILABLE");
    expect((await failure(reader.accountMarkets(OWNER))).code).toBe("CHAIN_UNAVAILABLE");
    expect(Date.now() - started).toBeLessThan(2_000);
    port.hangLogs = false;
    port.logs.push(dayListedLog(20n, [M1]));
    expect([...(await reader.markets())]).toEqual([M1]);
    expect(reader.scanned().toBlock).toBe(1_000n);
  });
});

describe("final review I2: bounded waits for the scan lock and for a read slot", () => {
  test("a scan that does not finish: a second call fails within the bound; a later call works once it ends", async () => {
    const { port, reader } = setup(10n, {
      waitMs: 100,
      pageTimeoutMs: 60_000,
      scanDeadlineMs: 60_000,
    });
    port.logs.push(dayListedLog(20n, [M1]), tradeLog(M1, 30n, OWNER));
    market(port, M1);
    const release = port.holdLogs();
    const first = reader.markets();
    await Bun.sleep(10); // the first scan holds the lock
    const started = Date.now();
    const second = await failure(reader.accountMarkets(OWNER));
    expect(second.code).toBe("CHAIN_UNAVAILABLE");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(Date.now() - started).toBeGreaterThanOrEqual(90);
    // A third caller queued behind the given-up one still waits for the running scan, never beside it.
    const third = reader.accountMarkets(OWNER);
    await Bun.sleep(20);
    expect(port.okLogCalls.length).toBe(0);
    release();
    expect([...(await first)]).toEqual([M1]);
    expect(await third).toEqual([M1]);
    // And later calls run normally.
    expect(await reader.accountMarkets(OWNER)).toEqual([M1]);
    expect((await reader.positions(OWNER)).positions.map((p) => p.market)).toEqual([M1]);
  });

  test("the default bound is 30 s", async () => {
    const { WAIT_MS } = await import("../../src/chain/reader.ts");
    expect(WAIT_MS).toBe(30_000);
  });

  test("a read that waits past the bound for a slot fails; the slot queue stays consistent", async () => {
    const { port, reader } = setup(10n, { maxInFlight: 1, waitMs: 50 });
    market(port, M1);
    port.readDelayMs = 300;
    const head = await reader.head();
    const slow = reader.read<bigint>(
      { address: M1, abi: iLMSRMarketAbi, functionName: "claimable", args: [OWNER] },
      head,
    );
    const started = Date.now();
    const waited = await failure(
      reader.read<number>({ address: M1, abi: iLMSRMarketAbi, functionName: "state" }, head),
    );
    expect(waited.code).toBe("CHAIN_UNAVAILABLE");
    expect(Date.now() - started).toBeLessThan(250);
    expect(await slow).toBe(0n);
    port.readDelayMs = 0;
    // The given-up caller left the queue: the next reads get the slot at once, one at a time.
    expect(
      await reader.read<number>({ address: M1, abi: iLMSRMarketAbi, functionName: "state" }, head),
    ).toBe(0);
    await Promise.all([reader.position(OWNER, M1, head), reader.position(OWNER, M1, head)]);
    expect(port.maxInFlight).toBe(1);
  });
});
