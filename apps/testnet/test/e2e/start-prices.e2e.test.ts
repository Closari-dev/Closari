// DeployLocal with start prices from the environment: the public test network's day is listed at the real price.
import { afterEach, expect, test } from "bun:test";
import { marketFactoryAbi } from "@closari/core";
import { type Chain, deployLocal, feedOf, startAnvil, tickerTokens } from "@closari/keeper/anvil";
import { discoverContracts } from "@closari/service";
import { type Address, parseAbi } from "viem";

const PORT = Number(process.env.TESTNET_E2E_RPC_PORT ?? 18_608) + 62;
/** Wed 2026-11-25 07:00 ET: DeployLocal lists that day for NVDA. */
const T0 = 1_795_608_000;
const DAY = 20_782;
const feedAbi = parseAbi([
  "function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)",
]);

let chain: Chain | undefined;
afterEach(async () => {
  await chain?.stop();
  chain = undefined;
});

async function deploy(env: Record<string, string>) {
  chain = await startAnvil(PORT, T0);
  const { client, at, rpc } = chain;
  await at(T0 + 1);
  const factory = await deployLocal(rpc, ["NVDA", "TSLA", "SPY"], env);
  const c = await discoverContracts(client, factory);
  const tokens = await tickerTokens(client, c.allowList);
  const price = async (t: string) => {
    const address = await feedOf(client, c.allowList, tokens[t] as Address);
    return (
      await client.readContract({ address, abi: feedAbi, functionName: "latestRoundData" })
    )[1];
  };
  const day = await client.readContract({
    address: factory,
    abi: marketFactoryAbi,
    functionName: "dayInfo",
    args: [tokens.NVDA as Address, DAY],
  });
  return { day, prices: [await price("NVDA"), await price("TSLA"), await price("SPY")] };
}

test("each feed starts at its price, a ticker without one at $100, and NVDA's day takes its price as reference", async () => {
  const { day, prices } = await deploy({
    CLOSARI_LOCAL_PRICE8_NVDA: "14190000000",
    CLOSARI_LOCAL_PRICE8_TSLA: "39280000000",
  });
  expect(prices).toEqual([14_190_000_000n, 39_280_000_000n, 10_000_000_000n]);
  expect(day.refPrice8).toBe(14_190_000_000n);
  expect(day.markets.length).toBeGreaterThan(0);
}, 300_000);

test("without prices nothing changes: NVDA at $188.12, the others at $100", async () => {
  const { day, prices } = await deploy({});
  expect(prices).toEqual([18_812_000_000n, 10_000_000_000n, 10_000_000_000n]);
  expect(day.refPrice8).toBe(18_812_000_000n);
}, 300_000);

test("a price of zero stops the deploy", async () => {
  await expect(deploy({ CLOSARI_LOCAL_PRICE8_TSLA: "0" })).rejects.toThrow(
    /start price out of range/,
  );
}, 300_000);
