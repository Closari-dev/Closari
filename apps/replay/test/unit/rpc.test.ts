// The collector's RPC client against a small JSON-RPC server on this machine.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { iStockTokenAbi, safeErrorText, settlement } from "@closari/core";
import {
  type Abi,
  decodeFunctionData,
  encodeFunctionResult,
  type Hex,
  multicall3Abi,
  parseAbi,
} from "viem";
import type { Asset } from "../../src/collect.ts";
import { checkChain, pacedRpc, stateWithRegistry, viemChain } from "../../src/rpc.ts";

const proxyAbi = parseAbi([
  "function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)",
  "function getRoundData(uint80 roundId) view returns (uint80, int256, uint256, uint256, uint80)",
]);
const { roundIdOf } = settlement;
const A: Asset = {
  ticker: "AAA",
  token: `0x${"1".repeat(40)}`,
  feed: `0x${"2".repeat(40)}`,
  tickPrice8: "50000000",
  tieBandBps: 50,
};

type Request = { id: number; method: string; params: unknown[] };
let requests: Request[] = [];
/** What the server does with the next requests, one entry each: an HTTP status to fail with. After that it answers. */
let failures: number[] = [];
/** The answer to one call inside a multicall; null reverts. */
let inner: (target: string, data: Hex) => Hex | null = () => null;

function answer({ method, params }: Request): unknown {
  if (method === "eth_chainId") return "0x1237"; // 4663
  if (method === "eth_getBlockByNumber")
    return {
      number: params[0] === "latest" ? "0x64" : params[0],
      timestamp: "0x6af9f5d0",
      transactions: [],
    };
  const [{ data }] = params as [{ data: Hex }];
  const { args } = decodeFunctionData({ abi: multicall3Abi, data });
  const calls = args?.[0] as readonly { target: string; callData: Hex }[];
  const result = calls.map((c) => {
    const r = inner(c.target, c.callData);
    return { success: r !== null, returnData: r ?? ("0x" as Hex) };
  });
  return encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result });
}
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = (await req.json()) as Request;
    requests.push(body);
    const status = failures.shift();
    if (status) return new Response("a page that names http://node/secret-key", { status });
    return Response.json({ jsonrpc: "2.0", id: body.id, result: answer(body) });
  },
});
afterAll(() => server.stop(true));
const url = `http://127.0.0.1:${server.port}/secret-key`;

let log: string[] = [];
beforeEach(() => {
  requests = [];
  failures = [];
  log = [];
});
const rpc = (maxCalls = 100) =>
  pacedRpc("public", url, { pauseMs: 0, retryMs: 1, maxCalls, log: (l) => log.push(l) });

describe("pacedRpc", () => {
  test("tries a failed call again, and counts every attempt", async () => {
    failures = [429, 503];
    const r = rpc();
    await checkChain(r, "public");
    expect(r.calls()).toBe(3);
    expect(requests).toHaveLength(3);
    expect(log).toEqual([
      "public RPC: HTTP request failed. (429), trying again in 0.001 s",
      "public RPC: HTTP request failed. (503), trying again in 0.002 s",
    ]);
  });

  test("gives up after six attempts, without a word of the URL", async () => {
    failures = Array(20).fill(429);
    const r = rpc();
    const e = await viemChain(r, null)
      .header("latest")
      .catch((x: unknown) => x);
    expect(r.calls()).toBe(6);
    expect(safeErrorText(e)).toBe("public RPC: HTTP request failed. (429), 6 times in a row");
    for (const line of [...log, safeErrorText(e)]) expect(line).not.toContain("secret");
  });

  test("stops at the limit, retries included", async () => {
    failures = Array(20).fill(500);
    const r = rpc(3);
    const e = await viemChain(r, null)
      .header(5)
      .catch((x: unknown) => x);
    expect(requests).toHaveLength(3);
    expect(safeErrorText(e)).toBe("the limit of 3 calls to the public RPC is reached");
  });

  test("another chain is refused", async () => {
    const other = Bun.serve({
      port: 0,
      fetch: async (req) =>
        Response.json({ jsonrpc: "2.0", id: ((await req.json()) as Request).id, result: "0x1" }),
    });
    const r = pacedRpc("archive", `http://127.0.0.1:${other.port}`, {
      pauseMs: 0,
      retryMs: 1,
      maxCalls: 5,
      log: () => {},
    });
    await expect(checkChain(r, "archive")).rejects.toThrow(
      "the archive RPC is on chain 1, not 4663",
    );
    await other.stop(true);
  });
});

describe("viemChain", () => {
  const ID = roundIdOf(1n, 7n);
  const round = (id: bigint, updatedAt: bigint) =>
    [id, 5n, updatedAt === 0n ? 0n : updatedAt - 12n, updatedAt, id] as const;
  const encodeRound = (
    functionName: "getRoundData" | "latestRoundData",
    r: ReturnType<typeof round>,
  ) => encodeFunctionResult({ abi: proxyAbi, functionName, result: r });

  test("a page of rounds is one call; zeros and a revert are rounds that were never written", async () => {
    inner = (_, data) => {
      const [id] = decodeFunctionData({ abi: proxyAbi, data }).args as [bigint];
      if (id === ID + 2n) return null;
      return encodeRound("getRoundData", round(id, id === ID ? 1_794_862_300n : 0n));
    };
    const r = rpc();
    expect(await viemChain(r, null).rounds(A.feed, [ID, ID + 1n, ID + 2n])).toEqual([
      { roundId: ID, answer: 5n, startedAt: 1_794_862_288, updatedAt: 1_794_862_300 },
      null,
      null,
    ]);
    expect(r.calls()).toBe(1);
  });

  test("a request that fails is an error, never an absent round", async () => {
    failures = Array(20).fill(500);
    await expect(viemChain(rpc(), null).rounds(A.feed, [ID])).rejects.toThrow("public RPC");
  });

  test("token state and latest round come from the archive RPC, in the block asked for", async () => {
    const values: Record<string, bigint | boolean> = {
      uiMultiplier: 3n,
      newUIMultiplier: 4n,
      effectiveAt: 5n,
      oraclePaused: true,
    };
    inner = (target, data) => {
      if (target.toLowerCase() === A.feed) return encodeRound("latestRoundData", round(ID, 900n));
      const abi = iStockTokenAbi as Abi;
      const { functionName } = decodeFunctionData({ abi, data });
      return encodeFunctionResult({ abi, functionName, result: values[functionName] });
    };
    const [any, archive] = [rpc(), rpc()];
    const chain = viemChain(any, archive);
    expect(await chain.states?.(1_000, [A])).toEqual([
      {
        token: { uiMultiplier: 3n, newUIMultiplier: 4n, effectiveAt: 5n, oraclePaused: true },
        latest: ID,
      },
    ]);
    expect([any.calls(), archive.calls()]).toEqual([0, 1]);
    expect(requests[0]?.params[1]).toBe("0x3e8");

    inner = () => null;
    await expect(chain.states?.(1_000, [A])).rejects.toThrow(
      "AAA: uiMultiplier does not answer in block 1000",
    );
  });
});

describe("a stock token with a registry, as on Base", () => {
  const latest = [7n, 100n, 1n, 1n, 7n];
  const ONE = 10n ** 18n;
  const read = (own: unknown[], round: unknown = latest) =>
    stateWithRegistry("NVDA", 5, own, round);

  test("the multiplier and an announced change come from the token, the pause from the registry", () => {
    expect(read([ONE, 8n * ONE, 99n, [ONE, true]])).toEqual({
      token: { uiMultiplier: ONE, newUIMultiplier: 8n * ONE, effectiveAt: 99n, oraclePaused: true },
      latest: 7n,
    });
  });

  test("before the token could announce a change, there is none", () => {
    expect(read([null, null, null, [2n * ONE, false]]).token).toEqual({
      uiMultiplier: 2n * ONE,
      newUIMultiplier: 2n * ONE,
      effectiveAt: 0n,
      oraclePaused: false,
    });
  });

  test("an answer that is missing or does not fit is never guessed", () => {
    expect(() => read([ONE, ONE, 0n, null])).toThrow("the registry does not answer in block 5");
    expect(() => read([ONE, null, 0n, [ONE, false]])).toThrow("answers only in part");
    expect(() => read([ONE, ONE, 0n, [2n * ONE, false]])).toThrow("two multipliers");
    expect(() => read([ONE, ONE, 0n, [ONE, false]], null)).toThrow("latestRoundData");
  });
});
