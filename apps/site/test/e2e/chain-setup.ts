// The smoke's chain: anvil with DeployLocal, Permit2, one listed day and a funded trader. With `settledDay` (the
// real-stack run) the chain starts a day earlier and that day is listed, settled from mock Chainlink rounds and
// swept beforehand, so the indexer has a final day and a round-evidence bundle to serve. Every key here is
// one of anvil's public test keys (test-only, never real funds).
import {
  clsrStakingAbi,
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  lMSRMarketAbi,
  marketFactoryAbi,
  settlement,
} from "@closari/core";
import { createKeeper, type Keeper } from "@closari/keeper";
import {
  acct,
  type Chain,
  deployLocal,
  keyOf,
  placePermit2,
  startAnvil,
  tickerTokens,
} from "@closari/keeper/anvil";
import { loadConfig } from "@closari/keeper/config";
import { MockRounds } from "@closari/keeper/mock";
import { discoverContracts, jsonLogger } from "@closari/service";
import { type Address, createWalletClient, erc20Abi, http, parseAbi, zeroAddress } from "viem";
import { foundry } from "viem/chains";

/** Wed 2026-11-25 12:00 UTC = 07:00 ET (the keeper e2e's T0). */
export const T0 = 1_795_608_000;
/** 2026-11-25. */
export const DAY_ID = 20782;
/** Tue 2026-11-24, the day `settledDay` lists and settles before DAY_ID. */
export const SETTLED_DAY_ID = DAY_ID - 1;
export const SETTLED_DATE = "2026-11-24";
const DAY = 86_400;
export const TICKERS = ["NVDA", "TSLA", "SPY"] as const;
/** The stock whose settled day ends as a tie in the launch profile. */
const TIED = "SPY";
const TIED_SHARES = 2_000_000n;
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
  /** DAY_ID ends: the keeper settles and sweeps its markets and pays the pool's queue. */
  passDay(): Promise<void>;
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

export type SetupOptions = {
  /** Start a day earlier and settle SETTLED_DAY_ID (listed, opened, closed, final and swept) before DAY_ID. */
  settledDay?: boolean;
  /** DeployLocal's launch profile: one market a stock, 3 USDG each, a pool of 100 USDG (template.ts). */
  small?: boolean;
};

/**
 * SETTLED_DAY_ID from its morning (DeployLocal listed NVDA and traded on it): the keeper lists the other tokens,
 * then, once settlement opens (more than SETTLE_DELAY after the close), settles, distributes and sweeps every
 * market. Leaves the chain at T0.
 */
async function settleDay(
  chain: Chain,
  k: Keeper,
  lines: string[],
  c: { calendar: Address; pool: Address },
  factory: Address,
  tokens: Record<string, Address>,
  whileTrading: () => Promise<void>,
): Promise<void> {
  const read = <T>(address: Address, abi: unknown, functionName: string, args: unknown[] = []) =>
    chain.client.readContract({ address, abi, functionName, args } as never) as Promise<T>;
  await idle(chain, k, lines);
  await whileTrading();
  const s = await read<{ openTs: bigint; closeTs: bigint }>(
    c.calendar,
    exchangeCalendarAbi,
    "session",
    [SETTLED_DAY_ID],
  );
  await chain.at(Number(s.closeTs) + settlement.SETTLE_DELAY + 1);
  const markets: Address[] = [];
  for (const t of TICKERS) {
    const list = await read<readonly Address[]>(factory, marketFactoryAbi, "marketsOf", [
      tokens[t],
      SETTLED_DAY_ID,
    ]);
    markets.push(...list.filter((m) => m !== zeroAddress));
  }
  if (markets.length === 0) throw new Error("no market listed on the settled day");
  // Final and swept: a traded market that is not swept keeps pool deposits frozen. This loop ticks through any
  // retry on the way, as the M5a stack does for its earliest day.
  for (let i = 0; i < 300; i++) {
    await k.tick();
    await chain.test.increaseTime({ seconds: 30 });
    await chain.test.mine({ blocks: 1 });
    const states = await Promise.all(
      markets.map((m) => read<number | bigint>(m, iLMSRMarketAbi, "state")),
    );
    const traded = await read<bigint>(c.pool, housePoolAbi, "tradedLiveMarkets");
    if (states.every((x) => Number(x) !== 0) && traded === 0n) {
      await chain.at(T0);
      return;
    }
  }
  throw new Error(`the settled day did not settle and sweep\n${lines.slice(-20).join("\n")}`);
}

/** `onStarted` receives anvil as soon as it runs, so a caller can stop it if setup is interrupted. */
export async function setupChain(
  port: number,
  onStarted?: (anvil: { stop(): Promise<void> }) => void,
  opts: SetupOptions = {},
): Promise<SetupResult> {
  const start = opts.settledDay ? T0 - DAY : T0;
  const chain = await startAnvil(port, start);
  onStarted?.(chain);
  try {
    return await setup(chain, start, opts);
  } catch (e) {
    await chain.stop();
    throw e;
  }
}

async function setup(chain: Chain, start: number, opts: SetupOptions): Promise<SetupResult> {
  const read = <T>(address: Address, abi: unknown, functionName: string, args: unknown[] = []) =>
    chain.client.readContract({ address, abi, functionName, args } as never) as Promise<T>;

  await chain.at(start + 1);
  const factory = await deployLocal(
    chain.rpc,
    [...TICKERS],
    opts.small ? { CLOSARI_LOCAL_PROFILE: "launch" } : {},
  );
  await placePermit2(chain.test);
  const c = await discoverContracts(chain.client, factory);
  const usdg = await read<Address>(c.pool, housePoolAbi, "USDG");
  const staking = await read<Address>(factory, marketFactoryAbi, "staking");
  const clsr = await read<Address>(staking, clsrStakingAbi, "token");

  const all = await tickerTokens(chain.client, c.allowList);
  const tokens: Record<string, Address> = {};
  for (const t of TICKERS) if (all[t]) tokens[t] = all[t];
  if (Object.keys(tokens).length !== TICKERS.length) throw new Error("tokens not found");

  // The keeper's listing and close bounties come from the router: fund them as the keeper e2e does.
  await write(chain, acct(0), usdg, usdgAbi, "mint", [FUNDER.address, 1_000_000_000n]);
  await write(chain, FUNDER, usdg, usdgAbi, "approve", [c.router, 100_000_000n]);
  await write(chain, FUNDER, c.router, feeRouterAbi, "fundBounty", [100_000_000n]);

  // List the day for the tokens DeployLocal did not.
  const lines: string[] = [];
  let tiedAt: bigint | null = null;
  const keeper = await createKeeper(
    loadConfig({
      RPC_URL: chain.rpc,
      KEEPER_PRIVATE_KEY: keyOf(KEEPER),
      FACTORY_ADDRESS: factory,
      MOCK_ROUNDS: "true",
      BOUNTY_CLAIM_MIN: "1",
      // In production the keeper pays traders out by itself; here the claim is the visitor's.
      CLAIM_TRADERS: "false",
      LOG_CHUNK_BLOCKS: "5000",
    }),
    {
      rounds: new MockRounds({
        plan: (r) =>
          tiedAt !== null && r.token === tokens[TIED] && r.dayId === SETTLED_DAY_ID
            ? { price8: tiedAt }
            : undefined,
      }),
      log: jsonLogger((l) => lines.push(l), "debug"),
    },
  );
  // On the launch's settled day SPY closes exactly at its strike: a tie, in which the trader holds 2 Yes shares.
  const tie = async () => {
    if (!opts.small) return;
    const [market] = await read<readonly Address[]>(factory, marketFactoryAbi, "marketsOf", [
      tokens[TIED],
      SETTLED_DAY_ID,
    ]);
    if (!market || market === zeroAddress) throw new Error("the tied market is not listed");
    const { edges } = await read<{ edges: readonly bigint[] }>(market, lMSRMarketAbi, "config");
    tiedAt = edges[0] ?? null;
    await write(chain, acct(0), usdg, usdgAbi, "mint", [TRADER.address, 10_000_000n]);
    await write(chain, TRADER, usdg, usdgAbi, "approve", [market, 10_000_000n]);
    const deadline = BigInt(start + 7_200);
    const buy = [1, TIED_SHARES, 10_000_000n, deadline, zeroAddress];
    await write(chain, TRADER, market, lMSRMarketAbi, "buy", buy);
  };
  if (opts.settledDay) await settleDay(chain, keeper, lines, c, factory, tokens, tie);
  await idle(chain, keeper, lines);
  const session = await read<{ openTs: bigint; closeTs: bigint }>(
    c.calendar,
    exchangeCalendarAbi,
    "session",
    [DAY_ID],
  );
  // 08:00 ET: trading ends when the session opens at 09:30, and the extra fee starts at 09:00.
  await chain.at(Number(session.openTs) - 5_400);

  const markets: Address[] = [];
  for (const t of TICKERS) {
    const list = await read<readonly Address[]>(factory, marketFactoryAbi, "marketsOf", [
      tokens[t],
      DAY_ID,
    ]);
    const listed = list.filter((m) => m !== zeroAddress);
    const want = opts.small ? 1 : 7;
    if (listed.length !== want)
      throw new Error(`${t}: ${listed.length} markets listed, expected ${want}`);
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
    passDay: async () => {
      await chain.test.setIntervalMining({ interval: 0 });
      await chain.test.setAutomine(true);
      await chain.at(Number(session.closeTs) + settlement.SETTLE_DELAY + 1);
      for (let i = 0; i < 300; i++) {
        await keeper.tick();
        await chain.test.increaseTime({ seconds: 30 });
        await chain.test.mine({ blocks: 1 });
        const [traded, first, end] = await Promise.all([
          read<bigint>(c.pool, housePoolAbi, "tradedLiveMarkets"),
          read<bigint>(c.pool, housePoolAbi, "queueHead"),
          read<bigint>(c.pool, housePoolAbi, "queueTail"),
        ]);
        if (traded === 0n && first === end) {
          await chain.test.setIntervalMining({ interval: 1 });
          return;
        }
      }
      throw new Error(`the day did not pass\n${lines.slice(-20).join("\n")}`);
    },
    stop: () => chain.stop(),
  };
}
