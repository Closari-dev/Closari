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

function stub() {
  const calls: string[] = [];
  const request = async ({ method, params }: { method: string; params?: unknown }) => {
    if (method === "eth_chainId") return "0x7a69";
    if (method === "eth_call") {
      const [{ data }] = params as [{ data: `0x${string}` }];
      const { functionName, args } = decodeFunctionData({ abi, data });
      calls.push(functionName);
      const value = functionName === "isMarket" ? args?.[0] === MARKET : answers[functionName];
      return encodeFunctionResult({ abi, functionName, result: value } as never);
    }
    throw new Error(`unexpected ${method}`);
  };
  return { calls, transport: custom({ request } as never) };
}

const cfg: LiveConfig = {
  mode: "live",
  apiUrl: "http://127.0.0.1:18702",
  chainId: 31337,
  rpcUrl: "http://127.0.0.1:18701",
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
