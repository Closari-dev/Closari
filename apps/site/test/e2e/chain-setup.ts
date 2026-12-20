// The smoke's chain: anvil with DeployLocal, Permit2, one listed day with its UP/DOWN open recorded, and a
// funded trader. Every key here is one of anvil's public test keys (test-only, never real funds).
import {
  clsrStakingAbi,
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  marketFactoryAbi,
  stockTokenAllowListAbi,
} from "@closari/core";
import { createKeeper, type Keeper } from "@closari/keeper";
import {
  acct,
  type Chain,
  deployLocal,
  keyOf,
  placePermit2,
  startAnvil,
} from "@closari/keeper/anvil";
import { loadConfig } from "@closari/keeper/config";
import { MockSource } from "@closari/keeper/mock";
import { discoverContracts, jsonLogger } from "@closari/service";
import {
  type Address,
  createWalletClient,
  erc20Abi,
  getAbiItem,
  http,
  keccak256,
  parseAbi,
  toBytes,
  zeroAddress,
} from "viem";
import { foundry } from "viem/chains";

/** Wed 2026-11-25 12:00 UTC = 07:00 ET (the keeper e2e's T0). */
export const T0 = 1_795_608_000;
/** 2026-11-25. */
export const DAY_ID = 20782;
export const TICKERS = ["NVDA", "TSLA", "SPY"] as const;
/** anvil account 1: the trader the wallet shim connects. DeployLocal also uses it as its multisig. */
export const TRADER = acct(1);
/** anvil account 2: DeployLocal's GUARDIAN. */
export const GUARDIAN = acct(2);
/** anvil account 3: the stub API's relayer, with no role. */
export const RELAYER = acct(3);
const KEEPER = 4;
const FUNDER = acct(5);
/** DeployLocal's MULTISIG_PK is anvil account 1's key. */
const MULTISIG = acct(1).address;

const USDG_FUND = 10_000_000_000n; // 10,000 USDG
const CLSR_FUND = 1_000_000n * 10n ** 18n; // 1,000,000 CLSR
const TIERS = [1_000n * 10n ** 18n, 10_000n * 10n ** 18n, 100_000n * 10n ** 18n] as const;

export const usdgAbi = parseAbi([
  "function mint(address to, uint256 amount)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
]);

export type SetupResult = {
  rpc: string;
  chain: Chain;
  factory: Address;
  usdg: Address;
  clsr: Address;
  tokens: Record<string, Address>;
  markets: Address[];
  dayId: number;
  stop(): Promise<void>;
};

const wallet = (rpc: string, a: ReturnType<typeof acct> | Address) =>
  createWalletClient({ account: a, chain: foundry, transport: http(rpc) });

async function write(
  chain: Chain,
  a: ReturnType<typeof acct> | Address,
  address: Address,
  abi: unknown,
  functionName: string,
  args: unknown[],
): Promise<void> {
  // A fixed limit: anvil's estimate for a buy can fall short (keeper e2e).
  const hash = await wallet(chain.rpc, a).writeContract({
    address,
    abi,
    functionName,
    args,
    gas: 5_000_000n,
  } as never);
  const r = await chain.client.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${functionName} reverted`);
}

/** Ticks until nothing is sent for 24 s of chain time, moving the clock 6 s between ticks. */
async function idle(chain: Chain, k: Keeper, lines: string[]): Promise<void> {
  let quietSince: number | undefined;
  for (let i = 0; i < 40; i++) {
    const r = await k.tick();
    const bad = r.results.filter((x) => x.status === "alert" || x.status === "reverted");
    if (bad.length > 0) {
      throw new Error(
        `keeper: ${bad.map((x) => `${x.action.kind} ${x.errorName} ${x.error}`).join("; ")}`,
      );
    }
    if (r.results.some((x) => x.status === "sent")) quietSince = undefined;
    else {
      quietSince ??= r.now;
      if (r.now - quietSince >= 24) return;
    }
    await chain.test.increaseTime({ seconds: 6 });
    await chain.test.mine({ blocks: 1 });
  }
  throw new Error(`keeper did not go idle\n${lines.slice(-20).join("\n")}`);
}

/** `onStarted` receives anvil as soon as it runs, so a caller can stop it if setup is interrupted. */
export async function setupChain(
  port: number,
  onStarted?: (anvil: { stop(): Promise<void> }) => void,
): Promise<SetupResult> {
  const chain = await startAnvil(port, T0);
  onStarted?.(chain);
  try {
    return await setup(chain);
  } catch (e) {
    await chain.stop();
    throw e;
  }
}

async function setup(chain: Chain): Promise<SetupResult> {
  const read = <T>(address: Address, abi: unknown, functionName: string, args: unknown[] = []) =>
    chain.client.readContract({ address, abi, functionName, args } as never) as Promise<T>;

  await chain.at(T0 + 1);
  const factory = await deployLocal(chain.rpc, [...TICKERS]);
  await placePermit2(chain.test);
  const c = await discoverContracts(chain.client, factory);
  const usdg = await read<Address>(c.pool, housePoolAbi, "USDG");
  const staking = await read<Address>(factory, marketFactoryAbi, "staking");
  const clsr = await read<Address>(staking, clsrStakingAbi, "token");

  const tokens: Record<string, Address> = {};
  const logs = await chain.client.getLogs({
    address: c.allowList,
    event: getAbiItem({ abi: stockTokenAllowListAbi, name: "AssetSet" }),
    fromBlock: 0n,
  });
  for (const l of logs) {
    const t = TICKERS.find((x) => keccak256(toBytes(`local:${x}`)) === l.args.asset?.pythId);
    if (t && l.args.token) tokens[t] = l.args.token;
  }
  if (Object.keys(tokens).length !== TICKERS.length) throw new Error("tokens not found");

  // The keeper pays listing and open bounties from the router: fund them as the keeper e2e does.
  await write(chain, acct(0), usdg, usdgAbi, "mint", [FUNDER.address, 1_000_000_000n]);
  await write(chain, FUNDER, usdg, usdgAbi, "approve", [c.router, 100_000_000n]);
  await write(chain, FUNDER, c.router, feeRouterAbi, "fundBounty", [100_000_000n]);

  // List the day for the tokens DeployLocal did not, then record every open at 09:30:05 ET.
  const lines: string[] = [];
  const keeper = await createKeeper(
    loadConfig({
      RPC_URL: chain.rpc,
      KEEPER_PRIVATE_KEY: keyOf(KEEPER),
      FACTORY_ADDRESS: factory,
      PRICE_SOURCE: "mock",
      BOUNTY_CLAIM_MIN: "1",
      LOG_CHUNK_BLOCKS: "5000",
    }),
    {
      prices: new MockSource({ defaultPrice8: 10_000_000_000n }),
      log: jsonLogger((l) => lines.push(l), "debug"),
    },
  );
  await idle(chain, keeper, lines);
  const session = await read<{ openTs: bigint; closeTs: bigint }>(
    c.calendar,
    exchangeCalendarAbi,
    "session",
    [DAY_ID],
  );
  const openTs = Number(session.openTs);
  await chain.at(openTs + 5);
  await idle(chain, keeper, lines);
  await chain.at(openTs + 1_800); // 10:00 ET

  const markets: Address[] = [];
  for (const t of TICKERS) {
    const list = await read<readonly Address[]>(factory, marketFactoryAbi, "marketsOf", [
      tokens[t],
      DAY_ID,
    ]);
    const listed = list.filter((m) => m !== zeroAddress);
    if (listed.length !== 8) throw new Error(`${t}: ${listed.length} markets listed, expected 8`);
    markets.push(...listed);
  }

  // The trader: 10,000 USDG and 1,000,000 CLSR (from DeployLocal's distribution multisig).
  await write(chain, acct(0), usdg, usdgAbi, "mint", [TRADER.address, USDG_FUND]);
  const clsrHeld = await read<bigint>(clsr, erc20Abi, "balanceOf", [TRADER.address]);
  if (clsrHeld < CLSR_FUND) {
    await chain.test.impersonateAccount({ address: MULTISIG });
    await write(chain, MULTISIG, clsr, erc20Abi, "transfer", [TRADER.address, CLSR_FUND]);
    await chain.test.stopImpersonatingAccount({ address: MULTISIG });
  }

  // ClsrStaking.setTiers is onlyTimelock; DeployLocal sets them, so this only runs on an older deploy.
  const tiers = await read<readonly bigint[]>(staking, clsrStakingAbi, "tiers");
  if (tiers.every((t) => t === 0n)) {
    const timelock = await read<Address>(staking, clsrStakingAbi, "timelock");
    await chain.test.impersonateAccount({ address: timelock });
    await chain.test.setBalance({ address: timelock, value: 10n ** 18n });
    await write(chain, timelock, staking, clsrStakingAbi, "setTiers", [TIERS]);
    await chain.test.stopImpersonatingAccount({ address: timelock });
  }

  // Block time advances in real time from here on: a block every second (deadlines are block time + 120 s).
  // (evm_setAutomine afterwards would switch interval mining off again.)
  await chain.test.setIntervalMining({ interval: 1 });

  return {
    rpc: chain.rpc,
    chain,
    factory,
    usdg,
    clsr,
    tokens,
    markets,
    dayId: DAY_ID,
    stop: () => chain.stop(),
  };
}
