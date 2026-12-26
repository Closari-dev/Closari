// One anvil chain with Closari deployed, two stakers past the 7-day warm-up, today's markets listed by the keeper,
// the indexer caught up, and the API wired to all of it.

import {
  clsrStakingAbi,
  exchangeCalendarAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  marketFactoryAbi,
  settlement,
  stockTokenAllowListAbi,
} from "@closari/core";
import { freshDatabase, type TestDb } from "@closari/db/testing";
import { type Indexer, loadIndexerConfig, openIndexer } from "@closari/indexer";
import { buy, send, T0, usdgAbi } from "@closari/indexer/testing";
import { createKeeper } from "@closari/keeper";
import {
  acct,
  type Chain,
  deployLocal,
  keyOf,
  placePermit2,
  startAnvil,
} from "@closari/keeper/anvil";
import { loadConfig } from "@closari/keeper/config";
import { MockRounds } from "@closari/keeper/mock";
import { discoverAll, type ServiceContracts } from "@closari/service";
import { type Address, createWalletClient, getAbiItem, http, parseAbi } from "viem";
import { foundry } from "viem/chains";
import assets from "../../../contracts/config/assets.8453.json" with { type: "json" };
import { createApp } from "../src/app.ts";
import { loadApiConfig } from "../src/config.ts";
import { type ApiDeps, openApi } from "../src/deps.ts";

const erc20 = parseAbi([
  "function transfer(address to, uint256 amount) returns (bool)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);
export const DAY = 20782; // Wed 2026-11-25, listed at T0
const FIRST_DAY = DAY - 8; // Tue 2026-11-17, listed by DeployLocal
export type Stack = {
  chain: Chain;
  factory: Address;
  c: ServiceContracts;
  usdg: Address;
  t: TestDb;
  ix: Indexer;
  deps: ApiDeps;
  app: ReturnType<typeof createApp>;
  markets: Address[];
  env: Record<string, string>;
  stop(): Promise<void>;
};

/** What the launch pool of 100 USDC allows: one market a stock, at the price of the listing, with the budget of the launch's configuration. */
export const SMALL = { strikeBps: [0], edgeBps: [], budget: BigInt(assets.budget) };

/** `template`: the markets of the listed day; without it those of DeployLocal's usual settings. */
export async function startStack(
  port: number,
  env: Record<string, string> = {},
  template?: { strikeBps: number[]; edgeBps: number[]; budget: bigint },
): Promise<Stack> {
  const start = T0 - 8 * 86_400; // Tue 2026-11-17 07:00 ET: DeployLocal lists that day
  const chain = await startAnvil(port, start);
  try {
    await chain.at(start + 1);
    const factory = await deployLocal(chain.rpc, ["NVDA"]);
    await placePermit2(chain.test);
    const c = await discoverAll(chain.client, factory);
    const clsr = c.clsr as Address;
    // Stakers: anvil account 1 (DeployLocal's multisig) holds the CLSR supply.
    for (const [i, amount] of [
      [10, 1_000n],
      [11, 10_000n],
    ] as const) {
      const a = acct(i);
      await chain.test.setBalance({ address: a.address, value: 10n ** 21n });
      await send(chain, acct(1), clsr, erc20, "transfer", [a.address, amount * 10n ** 18n]);
      await send(chain, a, clsr, erc20, "approve", [c.staking, amount * 10n ** 18n]);
      await send(chain, a, c.staking, clsrStakingAbi, "stake", [amount * 10n ** 18n]);
    }
    if (template) await setTemplate(chain, c, factory, template);
    const keeper = await createKeeper(
      loadConfig({
        RPC_URL: chain.rpc,
        KEEPER_PRIVATE_KEY: keyOf(4),
        FACTORY_ADDRESS: factory,
        MOCK_ROUNDS: "true",
        BOUNTY_CLAIM_MIN: "1",
        LOG_CHUNK_BLOCKS: "5000",
      }),
      { rounds: new MockRounds(), log: () => {} },
    );
    const tickUntil = async (done: () => Promise<boolean>, step: number, max: number) => {
      for (let i = 0; i < max; i++) {
        await keeper.tick();
        await chain.test.increaseTime({ seconds: step });
        await chain.test.mine({ blocks: 1 });
        if (await done()) return true;
      }
      return false;
    };
    // The earliest day (listed by DeployLocal) is settled as soon as settlement opens, more than SETTLE_DELAY after
    // its close, so the stack holds final markets too.
    const first = await chain.client.readContract({
      address: c.calendar,
      abi: exchangeCalendarAbi,
      functionName: "session",
      args: [FIRST_DAY],
    });
    await chain.at(Number(first.closeTs) + settlement.SETTLE_DELAY + 1);
    const firstMarkets = await listed(chain, factory, FIRST_DAY);
    // Settled and swept: a traded market that is not swept keeps pool deposits frozen.
    const firstDone = async () =>
      (await allFinal(chain, firstMarkets)) &&
      (await chain.client.readContract({
        address: c.pool,
        abi: housePoolAbi,
        functionName: "tradedLiveMarkets",
      })) === 0n;
    if (!(await tickUntil(firstDone, 30, 300)))
      throw new Error("the keeper did not settle and sweep the first day");
    for (const i of [6, 7, 9, 10, 11])
      await send(chain, acct(0), c.usdg, usdgAbi, "mint", [acct(i).address, 1_000_000_000_000n]);
    await chain.at(T0); // eight days after the stakes: they are mature
    let markets: Address[] = [];
    const listedNow = async () => {
      markets = await listed(chain, factory, DAY);
      return markets.length > 0;
    };
    if (!(await tickUntil(listedNow, 6, 60)))
      throw new Error("the keeper did not list today's markets");
    const t = await freshDatabase();
    const ix = await openIndexer(
      loadIndexerConfig({
        DATABASE_URL: t.url,
        RPC_ARCHIVE: "false",
        RPC_URL: chain.rpc,
        FACTORY_ADDRESS: factory,
        START_BLOCK: "1",
      }),
      { log: () => {} },
    );
    await ix.tick();
    const fullEnv = {
      DATABASE_URL: t.url,
      RPC_URL: chain.rpc,
      FACTORY_ADDRESS: factory,
      RELAYER_PRIVATE_KEY: keyOf(5),
      RELAY_PUBLIC_TEST_ACCOUNTS: "true",
      ...env,
    };
    const deps = await openApi(loadApiConfig(fullEnv), { log: () => {} });
    return {
      chain,
      factory,
      c,
      usdg: c.usdg,
      t,
      ix,
      deps,
      app: createApp(deps),
      markets,
      env: fullEnv,
      async stop() {
        deps.stop();
        await ix.close();
        await deps.sql.end({ timeout: 5 });
        await t.drop();
        await chain.stop();
      },
    };
  } catch (e) {
    await chain.stop();
    throw e;
  }
}

/** As the owner does through the timelock, for the days that are listed from now on. */
async function setTemplate(
  chain: Chain,
  c: ServiceContracts,
  factory: Address,
  t: { strikeBps: number[]; edgeBps: number[]; budget: bigint },
): Promise<void> {
  const { client, test } = chain;
  const timelock = await client.readContract({
    address: factory,
    abi: marketFactoryAbi,
    functionName: "timelock",
  });
  const [log] = await client.getLogs({
    address: factory,
    event: getAbiItem({ abi: marketFactoryAbi, name: "DayListed" }),
    fromBlock: 0n,
  });
  const token = log?.args.token as Address;
  const asset = await client.readContract({
    address: c.allowList,
    abi: stockTokenAllowListAbi,
    functionName: "asset",
    args: [token],
  });
  const w = createWalletClient({ account: timelock, chain: foundry, transport: http(chain.rpc) });
  await test.impersonateAccount({ address: timelock });
  await test.setBalance({ address: timelock, value: 10n ** 18n });
  const hashes = [
    await w.writeContract({
      address: factory,
      abi: marketFactoryAbi,
      functionName: "setTemplate",
      args: [t.strikeBps, t.edgeBps],
    }),
    await w.writeContract({
      address: c.allowList,
      abi: stockTokenAllowListAbi,
      functionName: "setAsset",
      args: [token, { ...asset, budgetAbove: t.budget, budgetRange: t.budget }],
    }),
  ];
  for (const hash of hashes)
    if ((await client.waitForTransactionReceipt({ hash })).status !== "success")
      throw new Error("the template was not set");
  await test.stopImpersonatingAccount({ address: timelock });
}

/** A day's markets, from the factory's DayListed logs (in slot order, skipped slots removed). */
async function listed(chain: Chain, factory: Address, dayId: number): Promise<Address[]> {
  const logs = await chain.client.getLogs({
    address: factory,
    event: getAbiItem({ abi: marketFactoryAbi, name: "DayListed" }),
    args: { dayId },
    fromBlock: 0n,
  });
  return logs.flatMap((l) =>
    [...(l.args.markets ?? [])].filter((m) => m !== "0x0000000000000000000000000000000000000000"),
  );
}

async function allFinal(chain: Chain, markets: Address[]): Promise<boolean> {
  if (!markets.length) return false;
  const states = await Promise.all(
    markets.map((m) =>
      chain.client.readContract({ address: m, abi: iLMSRMarketAbi, functionName: "state" }),
    ),
  );
  return states.every((s) => Number(s) !== 0);
}

export { buy };
