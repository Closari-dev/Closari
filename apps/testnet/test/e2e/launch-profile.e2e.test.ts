// CLOSARI_LOCAL_PROFILE=launch: the public test network with the launch settings, at real prices.
import { afterEach, expect, test } from "bun:test";
import { housePoolAbi, iLMSRMarketAbi, marketFactoryAbi, timelock } from "@closari/core";
import { createKeeper } from "@closari/keeper";
import {
  acct,
  type Chain,
  deployLocal,
  keyOf,
  startAnvil,
  tickerTokens,
} from "@closari/keeper/anvil";
import { loadConfig } from "@closari/keeper/config";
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
import assets from "../../../../contracts/config/assets.8453.json" with { type: "json" };

const PORT = Number(process.env.TESTNET_E2E_RPC_PORT ?? 18_608) + 66;
/** Wed 2026-11-25 07:00 ET: DeployLocal lists that day for NVDA. */
const T0 = 1_795_608_000;
const DAY = 20_782;
/** The launch profile reads the same file: which stocks, how much for each market, and the step of each one's strikes. */
const STOCKS: string[] = assets.tickers;
const BUDGET = BigInt(assets.budget);
const stepOf = (t: string) => BigInt((assets.tickPrice8 as Record<string, number>)[t] as number);
/** Prices that are on no step, cheap and dear ones in turn. */
const priceOf = (t: string) =>
  [13_542_000_000n, 39_126_000_000n, 3_714_000_000n, 16_027_000_000n][
    STOCKS.indexOf(t) % 4
  ] as bigint;
const PRICES = Object.fromEntries(
  STOCKS.map((t) => [`CLOSARI_LOCAL_PRICE8_${t}`, String(priceOf(t))]),
);
const CAP = 10_000_000_000n;
const usdgAbi = parseAbi([
  "function mint(address to, uint256 amount)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
]);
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

test("launch: one market a stock with the configured budget and step, on 100 USDC, behind a timelock of one hour", async () => {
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
  expect(await read<unknown>(factory, marketFactoryAbi, "template")).toEqual([[0], []]);
  expect(await read<unknown>(factory, marketFactoryAbi, "fees")).toEqual([25, 250]);
  expect(await read<bigint>(factory, marketFactoryAbi, "listingBounty")).toBe(10_000n);
  expect(await read<unknown>(c.oracle, oracleAbi, "bounties")).toEqual([20_000n, 10_000n]);
  expect(await read<unknown>(c.pool, housePoolAbi, "limits")).toEqual([500, 2_000, 25]);
  expect(await read<Address>(c.pool, housePoolAbi, "depositor")).toBe(acct(0).address);
  expect(await read<bigint>(c.pool, housePoolAbi, "totalSupply")).toBe(100_000_000n);
  expect(await read<bigint>(c.pool, housePoolAbi, "depositCap")).toBe(CAP);

  // DeployLocal listed NVDA and traded on it; anybody lists the others, as the keeper does.
  const wallet = createWalletClient({
    account: privateKeyToAccount(keyOf(4)),
    chain: foundry,
    transport: http(rpc),
  });
  for (const t of STOCKS.slice(1)) {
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
  const edges: Record<string, bigint[]> = {};
  for (const t of STOCKS) {
    const markets = await read<Address[]>(factory, marketFactoryAbi, "marketsOf", [tokens[t], DAY]);
    const configs = await Promise.all(
      markets.map((m) =>
        read<{ budget: bigint; baseFeeBps: number; edges: bigint[] }>(m, iLMSRMarketAbi, "config"),
      ),
    );
    expect(configs.map((x) => [x.budget, x.baseFeeBps])).toEqual([[BUDGET, 25]]);
    edges[t] = configs.flatMap((x) => x.edges);
  }
  // The reference price, rounded to the stock's own step.
  for (const t of STOCKS) {
    const step = stepOf(t);
    expect([t, edges[t]]).toEqual([t, [((priceOf(t) + step / 2n) / step) * step]]);
  }
  // 0.10 for the cheap one that needs it, 0.50 for the rest.
  expect(new Set(STOCKS.map(stepOf))).toEqual(new Set([50_000_000n, 10_000_000n]));
  expect(await read<bigint>(c.pool, housePoolAbi, "reserved")).toBe(BigInt(STOCKS.length) * BUDGET);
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

test("launch: a stranger deposits up to the cap, leaves in part at once and in part by the queue, and the guardian closes only the way in", async () => {
  chain = await startAnvil(PORT, T0);
  const { client, at, rpc, test: node } = chain;
  await at(T0 + 1);
  const factory = await deployLocal(rpc, STOCKS, { CLOSARI_LOCAL_PROFILE: "launch", ...PRICES });
  const c = await discoverContracts(client, factory);
  const read = <T>(address: Address, abi: unknown, functionName: string, args: unknown[] = []) =>
    client.readContract({ address, abi, functionName, args } as never) as Promise<T>;
  const usdg = await read<Address>(c.pool, housePoolAbi, "USDG");
  const send = async (
    account: ReturnType<typeof acct> | Address,
    address: Address,
    abi: unknown,
    functionName: string,
    args: unknown[],
  ) => {
    const { request } = await client.simulateContract({
      account,
      address,
      abi,
      functionName,
      args,
    } as never);
    const wallet = createWalletClient({ account, chain: foundry, transport: http(rpc) });
    const hash = await wallet.writeContract(request as never);
    expect((await client.waitForTransactionReceipt({ hash })).status).toBe("success");
  };
  const stranger = acct(8);
  const held = (who: Address) => read<bigint>(usdg, usdgAbi, "balanceOf", [who]);
  const shares = () => read<bigint>(c.pool, housePoolAbi, "balanceOf", [stranger.address]);
  await send(acct(0), usdg, usdgAbi, "mint", [stranger.address, 2n * CAP]);
  await send(stranger, usdg, usdgAbi, "approve", [c.pool, 2n * CAP]);
  const deposit = (amount: bigint) =>
    send(stranger, c.pool, housePoolAbi, "deposit", [amount, stranger.address, 0n]);

  // In: up to the cap, and not one unit more. A market is trading already.
  await deposit(50_000_000n);
  const room = CAP - (await read<bigint>(c.pool, housePoolAbi, "navDeposit"));
  await expect(deposit(room + 1n)).rejects.toThrow(/DepositCapReached/);
  await deposit(room);
  await expect(deposit(1_000_000n)).rejects.toThrow(/DepositCapReached/);

  // Out at once, any amount.
  const before = await held(stranger.address);
  await send(stranger, c.pool, housePoolAbi, "withdrawInstant", [1_000_000n, stranger.address, 0n]);
  expect((await held(stranger.address)) - before).toBeGreaterThan(950_000n);

  // By the queue, from 10 USDG on; the way in closed by the guardian changes nothing about it.
  const receiver = acct(9).address;
  const ask = (n: bigint) => send(stranger, c.pool, housePoolAbi, "requestWithdraw", [n, receiver]);
  await expect(ask(9_000_000n)).rejects.toThrow(/RequestTooSmall/);
  const guardian = await read<Address>(factory, marketFactoryAbi, "guardian");
  await node.impersonateAccount({ address: guardian });
  await node.setBalance({ address: guardian, value: 10n ** 18n });
  await send(guardian, c.pool, housePoolAbi, "closeDeposits", []);
  await expect(deposit(1_000_000n)).rejects.toThrow(/NotDepositor/);
  await ask(await shares());

  // The evening: the keeper settles, sweeps and pays the stranger, who lost or gained with the pool.
  const keeper = await createKeeper(
    loadConfig({
      RPC_URL: rpc,
      KEEPER_PRIVATE_KEY: keyOf(4),
      FACTORY_ADDRESS: factory,
      MOCK_ROUNDS: "true",
    }),
    { log: () => {} },
  );
  await at(T0 + 9 * 3_600 + 305); // 16:05 ET
  for (let i = 0; i < 40 && (await held(receiver)) === 0n; i++) {
    await keeper.tick();
    await node.increaseTime({ seconds: 6 });
    await node.mine({ blocks: 1 });
  }
  const paid = await held(receiver);
  expect(paid).toBeGreaterThan((CAP * 98n) / 100n);
  expect(paid).toBeLessThan(CAP);
  // The team's part is what is left.
  expect(await read<bigint>(c.pool, housePoolAbi, "navInstant")).toBeGreaterThan(90_000_000n);
  expect(await read<bigint>(c.pool, housePoolAbi, "queuedShares")).toBe(0n);
}, 300_000);

test("a profile that does not exist stops the deploy", async () => {
  chain = await startAnvil(PORT, T0);
  await chain.at(T0 + 1);
  await expect(deployLocal(chain.rpc, STOCKS, { CLOSARI_LOCAL_PROFILE: "lunch" })).rejects.toThrow(
    /unknown CLOSARI_LOCAL_PROFILE/,
  );
}, 300_000);
