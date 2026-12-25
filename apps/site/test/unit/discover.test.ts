import { describe, expect, test } from "bun:test";
import { clsrStakingAbi, housePoolAbi, lMSRMarketAbi, marketFactoryAbi } from "@closari/core";
import { type Address, custom, decodeFunctionData, encodeFunctionResult, getAddress } from "viem";
import { createReader } from "../../src/live/chain/client.ts";
import {
  createMarketCheck,
  discover,
  discoveryRetryMs,
  withMarketFacts,
} from "../../src/live/chain/discover.ts";
import type { LiveConfig } from "../../src/live/config.ts";

const A = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const FACTORY = A(1);
const MARKET = getAddress("0x00000000000000000000000000000000000000ab");
const abi = [...marketFactoryAbi, ...housePoolAbi, ...clsrStakingAbi, ...lMSRMarketAbi];
const answers: Record<string, unknown> = {
  pool: A(2),
  staking: A(3),
  router: A(4),
  oracle: A(5),
  USDG: A(6),
  token: A(7),
  PERMIT2: A(8),
  WITNESS_TYPE_STRING: "Witness(uint256 x)",
};

/** `code`: what eth_getCode answers for the staking address, or an error. */
function stub(code: string | Error = "0x6000") {
  const calls: string[] = [];
  const request = async ({ method, params }: { method: string; params?: unknown }) => {
    if (method === "eth_chainId") return "0x7a69";
    if (method === "eth_getCode") {
      calls.push(`code:${(params as [string])[0]}`);
      if (code instanceof Error) throw code;
      return code;
    }
    if (method === "eth_call") {
      const [{ data }] = params as [{ data: `0x${string}` }];
      const { functionName, args } = decodeFunctionData({ abi, data });
      calls.push(functionName);
      const value = functionName === "isMarket" ? args?.[0] === MARKET : answers[functionName];
      return encodeFunctionResult({ abi, functionName, result: value } as never);
    }
    throw new Error(`unexpected ${method}`);
  };
  return { calls, transport: custom({ request } as never, { retryCount: 0 }) };
}

const cfg: LiveConfig = {
  mode: "live",
  apiUrl: "http://127.0.0.1:18702",
  chainId: 31337,
  rpcUrl: "http://127.0.0.1:18701",
  fallbackRpcUrl: null,
  factory: FACTORY,
  explorerUrl: null,
  faucetUrl: null,
  builder: A(9),
  walletConnectProjectId: null,
};

describe("discover", () => {
  test("reads the contract graph from the factory", async () => {
    const { transport } = stub();
    const c = await discover(createReader(cfg, transport), FACTORY);
    expect(c).toEqual({
      factory: FACTORY,
      pool: A(2),
      staking: A(3),
      router: A(4),
      oracle: A(5),
      usdg: A(6),
      clsr: A(7),
      permit2: null,
      witnessTypeString: null,
    });
  });
  test("no code at the staking address: no token, everything else as ever, and token() is not asked", async () => {
    const { transport, calls } = stub("0x");
    const c = await discover(createReader(cfg, transport), FACTORY);
    expect(c).toMatchObject({ staking: A(3), clsr: null, pool: A(2), usdg: A(6), router: A(4) });
    expect(calls).toContain(`code:${A(3)}`);
    expect(calls).not.toContain("token");
  });
  test("code that cannot be read is an error, never a missing contract", async () => {
    const { transport } = stub(new Error("timeout"));
    await expect(discover(createReader(cfg, transport), FACTORY)).rejects.toBeDefined();
  });
  test("a staking contract whose token() fails is an error too", async () => {
    const { transport } = stub();
    const broken = custom({
      request: async (r: { method: string; params?: unknown }) => {
        const [call] = (r.params ?? []) as [{ data?: `0x${string}` }?];
        if (r.method === "eth_call" && call?.data) {
          const { functionName } = decodeFunctionData({ abi, data: call.data });
          if (functionName === "token") return "0x";
        }
        return transport({} as never).request(r as never);
      },
    } as never);
    await expect(discover(createReader(cfg, broken), FACTORY)).rejects.toBeDefined();
  });
  test("withMarketFacts fills permit2 and witness", async () => {
    const { transport } = stub();
    const r = createReader(cfg, transport);
    const c = await withMarketFacts(r, await discover(r, FACTORY), MARKET);
    expect(c.permit2).toBe(A(8));
    expect(c.witnessTypeString).toBe("Witness(uint256 x)");
  });
  test("createMarketCheck caches per lowercase address", async () => {
    const { transport, calls } = stub();
    const check = createMarketCheck(createReader(cfg, transport), FACTORY);
    expect(await check(MARKET)).toBe(true);
    expect(await check(MARKET.toLowerCase() as Address)).toBe(true);
    expect(await check(MARKET.toUpperCase().replace("0X", "0x") as Address)).toBe(true);
    expect(calls.filter((n) => n === "isMarket")).toHaveLength(1);
  });
  test("a transient isMarket failure is retried", async () => {
    let n = 0;
    const request = async ({ method, params }: { method: string; params?: unknown }) => {
      if (method === "eth_chainId") return "0x7a69";
      n++;
      if (n === 1) throw new Error("boom");
      const [{ data }] = params as [{ data: `0x${string}` }];
      const { functionName } = decodeFunctionData({ abi, data });
      return encodeFunctionResult({ abi, functionName, result: true } as never);
    };
    const check = createMarketCheck(
      createReader(cfg, custom({ request } as never, { retryCount: 0 })),
      FACTORY,
    );
    await expect(check(MARKET)).rejects.toBeDefined();
    expect(await check(MARKET)).toBe(true);
    expect(n).toBe(2);
  });
});

describe("discoveryRetryMs", () => {
  test("2 s, doubling, capped at 30 s", () => {
    expect([0, 1, 2, 3, 4, 5, 20].map(discoveryRetryMs)).toEqual([
      2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000,
    ]);
  });
});
