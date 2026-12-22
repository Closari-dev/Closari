// CLOSARI_LOCAL_PROFILE=launch: the public test network with the launch settings, at real prices.
import { afterEach, expect, test } from "bun:test";
import { housePoolAbi, iLMSRMarketAbi, marketFactoryAbi, timelock } from "@closari/core";
import {
  acct,
  type Chain,
  deployLocal,
  keyOf,
  startAnvil,
  tickerTokens,
} from "@closari/keeper/anvil";
import { discoverContracts } from "@closari/service";
import {
  type Address,
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  http,
  parseAbi,
  parseAbiParameters,
  zeroHash,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";

const PORT = Number(process.env.TESTNET_E2E_RPC_PORT ?? 18_608) + 66;
/** Wed 2026-11-25 07:00 ET: DeployLocal lists that day for NVDA. */
const T0 = 1_795_608_000;
const DAY = 20_782;
const STOCKS = ["NVDA", "TSLA", "PLTR"];
const PRICES = {
  CLOSARI_LOCAL_PRICE8_NVDA: "13542000000",
  CLOSARI_LOCAL_PRICE8_TSLA: "39126000000",
  CLOSARI_LOCAL_PRICE8_PLTR: "20580000000",
};
const BUDGET = 140_000_000n;
const oracleAbi = parseAbi(["function bounties() view returns (uint96, uint96)"]);
/** Solady's Timelock, the batch mode that DeployLocal uses. */
const MODE = "0x0100000000007821000100000000000000000000000000000000000000000000";
const proposeAbi = parseAbi([
  "function propose(bytes32 mode, bytes executionData, uint256 delay) returns (bytes32)",
  "error TimelockInsufficientDelay(uint256 delay, uint256 minDelay)",
]);

let chain: Chain | undefined;
afterEach(async () => {
  await chain?.stop();
  chain = undefined;
});

test("launch: nine markets of 140 USDG at real prices, on 5,000 USDG, behind a timelock of one hour", async () => {
  chain = await startAnvil(PORT, T0);
  const { client, at, rpc } = chain;
  await at(T0 + 1);
  const factory = await deployLocal(rpc, STOCKS, { CLOSARI_LOCAL_PROFILE: "launch", ...PRICES });
  const c = await discoverContracts(client, factory);
  const tokens = await tickerTokens(client, c.allowList);
  expect(Object.keys(tokens).sort()).toEqual([...STOCKS].sort());
  const read = <T>(address: Address, abi: unknown, functionName: string, args: unknown[] = []) =>
    client.readContract({ address, abi, functionName, args } as never) as Promise<T>;

  // What the launch manifest says.
  expect(await read<unknown>(factory, marketFactoryAbi, "template")).toEqual([
    [-150, 150],
    [-150, 150],
  ]);
  expect(await read<unknown>(factory, marketFactoryAbi, "fees")).toEqual([25, 250]);
  expect(await read<bigint>(factory, marketFactoryAbi, "listingBounty")).toBe(1_000_000n);
  expect(await read<unknown>(c.oracle, oracleAbi, "bounties")).toEqual([2_000_000n, 1_000_000n]);
  expect(await read<unknown>(c.pool, housePoolAbi, "limits")).toEqual([500, 5_000, 25]);
  expect(await read<Address>(c.pool, housePoolAbi, "depositor")).toBe(acct(0).address);
  expect(await read<bigint>(c.pool, housePoolAbi, "totalSupply")).toBe(5_000_000_000n);

  // DeployLocal listed NVDA and traded on it; anybody lists the other two, as the keeper does.
  const wallet = createWalletClient({
    account: privateKeyToAccount(keyOf(4)),
    chain: foundry,
    transport: http(rpc),
  });
  for (const t of ["TSLA", "PLTR"]) {
    const { request } = await client.simulateContract({
      account: wallet.account,
      address: factory,
      abi: marketFactoryAbi,
      functionName: "listDay",
      args: [tokens[t] as Address, DAY],
    });
    const hash = await wallet.writeContract(request);
    expect((await client.waitForTransactionReceipt({ hash })).status).toBe("success");
  }
  const edges: Record<string, string[][]> = {};
  for (const t of STOCKS) {
    const markets = await read<Address[]>(factory, marketFactoryAbi, "marketsOf", [tokens[t], DAY]);
    const configs = await Promise.all(
      markets.map((m) =>
        read<{ budget: bigint; baseFeeBps: number; edges: bigint[] }>(m, iLMSRMarketAbi, "config"),
      ),
    );
    expect(configs.map((x) => [x.budget, x.baseFeeBps])).toEqual(Array(3).fill([BUDGET, 25]));
    edges[t] = configs.map((x) => x.edges.map((e) => (Number(e) / 1e8).toFixed(2)));
  }
  expect(edges).toEqual({
    NVDA: [["133.50"], ["137.50"], ["133.50", "137.50"]],
    TSLA: [["385.50"], ["397.00"], ["385.50", "397.00"]],
    PLTR: [["202.50"], ["209.00"], ["202.50", "209.00"]],
  });
  expect(await read<bigint>(c.pool, housePoolAbi, "reserved")).toBe(9n * BUDGET);
  expect(await read<bigint>(c.pool, housePoolAbi, "tradedLiveMarkets")).toBe(1n);

  // The timelock: nothing waits, and from now on a change takes an hour.
  const lock = await read<Address>(factory, marketFactoryAbi, "timelock");
  expect(await read<bigint>(lock, timelock.timelockAbi, "minDelay")).toBe(3_600n);
  const count = async (eventName: "Proposed" | "Executed") =>
    (
      await client.getLogs({
        address: lock,
        event: timelock.timelockAbi.find(
          (x) => x.type === "event" && x.name === eventName,
        ) as never,
        fromBlock: 0n,
      })
    ).length;
  const proposed = await count("Proposed");
  expect(proposed).toBeGreaterThan(0);
  expect(await count("Executed")).toBe(proposed);
  const call = encodeFunctionData({
    abi: marketFactoryAbi,
    functionName: "setFees",
    args: [50, 250],
  });
  const batch = encodeAbiParameters(parseAbiParameters("(address,uint256,bytes)[], bytes"), [
    [[factory, 0n, call]],
    encodeAbiParameters(parseAbiParameters("bytes32, bytes32"), [zeroHash, zeroHash]),
  ]);
  const propose = (delay: bigint) =>
    client.simulateContract({
      account: acct(1).address,
      address: lock,
      abi: proposeAbi,
      functionName: "propose",
      args: [MODE, batch, delay],
    });
  await expect(propose(3_599n)).rejects.toThrow(/TimelockInsufficientDelay/);
  await propose(3_600n);
}, 300_000);

test("a profile that does not exist stops the deploy", async () => {
  chain = await startAnvil(PORT, T0);
  await chain.at(T0 + 1);
  await expect(deployLocal(chain.rpc, STOCKS, { CLOSARI_LOCAL_PROFILE: "lunch" })).rejects.toThrow(
    /unknown CLOSARI_LOCAL_PROFILE/,
  );
}, 300_000);
