// The opening weeks: one market of 2 USDC for each of the launch's stocks, a pool of 100 USDC, a bounty fund of 5 USDC and a keeper with 0.003 ETH, at the
// price of gas on chain 8453 in December 2026. What a day costs, and what one transaction asks to have in the wallet.
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  feeRouterAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  chain as launch,
  marketFactoryAbi,
  settlement,
  settlementOracleAbi,
  stockTokenAllowListAbi,
} from "@closari/core";
import { type Contracts, discoverContracts, jsonLogger } from "@closari/service";
import { type Address, createWalletClient, http, parseAbi, toHex, zeroAddress } from "viem";
import { foundry } from "viem/chains";
import { loadConfig } from "../../src/config.ts";
import type { ExecResult } from "../../src/executor.ts";
import { createKeeper, type Keeper } from "../../src/keeper.ts";
import { MockRounds } from "../../src/mock-rounds.ts";
import { acct, type Chain, deployLocal, keyOf, startAnvil, tickerTokens } from "./anvil.ts";

const PORT = Number(process.env.KEEPER_TEST_RPC_PORT ?? 18_599) + 7;
const T0 = 1_795_608_000; // Wed 2026-11-25 07:00 ET
const [WED, MON, TUE, WED2] = [20_782, 20_787, 20_788, 20_789];
/** As many as strangers can make in a pool of 10,000 USDC at 10 USDC each. */
const REQUESTS = 980;
const STOCKS = launch.LAUNCH_STOCKS.map((s) => s.ticker);
const N = STOCKS.length;
const BUDGET = 2_000_000n;
const BASE_FEE = 20_000_000n; // 0.02 gwei
const WALLET = 3_000_000_000_000_000n; // 0.003 ETH
const RESERVE = 1_000_000_000_000_000n; // MIN_BALANCE_WEI
const usdgAbi = parseAbi([
  "function mint(address to, uint256 amount)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
]);

let chain: Chain;
let c: Contracts;
let usdg: Address;
let tokens: Address[];
let keeper: Keeper;
let node: ReturnType<typeof Bun.serve>;
// Every day closes 5% up: no market ends in its tie band, whatever strikes the profile has.
const rounds = new MockRounds({ plan: (q) => ({ price8: (q.refPrice8 * 105n) / 100n }) });
const lines: string[] = [];
/** What the keeper has asked its node for: each call in a batch counts, as Base's own public node counts them. */
let calls = 0;
const TRADER = acct(6);
const STRANGER = acct(8);
const log = jsonLogger((l) => lines.push(l), "debug");

const read = <T>(address: Address, abi: unknown, functionName: string, args: unknown[] = []) =>
  chain.client.readContract({ address, abi, functionName, args } as never) as Promise<T>;
async function write(
  account: ReturnType<typeof acct> | Address,
  address: Address,
  abi: unknown,
  functionName: string,
  args: unknown[],
) {
  const w = createWalletClient({ account, chain: foundry, transport: http(chain.rpc) });
  const hash = await w.writeContract({
    address,
    abi,
    functionName,
    args,
    gas: 5_000_000n,
    maxFeePerGas: 1_000_000_000n,
    maxPriorityFeePerGas: 0n,
  } as never);
  const r = await chain.client.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${functionName} reverted`);
}
const balance = () => chain.client.getBalance({ address: keeper.address });
const markets = (t: Address, d: number) =>
  read<Address[]>(c.factory, marketFactoryAbi, "marketsOf", [t, d]);

/** One share of the side that wins, in each stock's market of the day. */
async function trade(d: number) {
  for (const t of tokens) {
    const m = (await markets(t, d))[0] as Address;
    await write(TRADER, usdg, usdgAbi, "approve", [m, 2n ** 255n]);
    await write(TRADER, m, iLMSRMarketAbi, "buy", [
      0,
      1_000_000n,
      2n ** 255n,
      2n ** 63n,
      zeroAddress,
    ]);
  }
}

/** Ticks at the live chain's price of gas until nothing has been sent for 24 seconds. */
async function idle(): Promise<ExecResult[]> {
  const all: ExecResult[] = [];
  for (let quiet = 0; quiet < 5; ) {
    await chain.test.setNextBlockBaseFeePerGas({ baseFeePerGas: BASE_FEE });
    await chain.test.increaseTime({ seconds: 6 });
    await chain.test.mine({ blocks: 1 });
    const { results } = await keeper.tick();
    all.push(...results);
    quiet = results.some((x) => x.status === "sent") ? 0 : quiet + 1;
    if (all.length > 300) throw new Error("the keeper does not come to rest");
  }
  expect(
    all
      .filter((r) => r.status === "alert" || r.status === "reverted" || r.status === "retry")
      .map((r) => `${r.action.kind} ${r.errorName} ${r.error}`),
  ).toEqual([]);
  return all;
}
const count = (rs: ExecResult[]) => {
  const n: Record<string, number> = {};
  for (const r of rs) if (r.status === "sent") n[r.action.kind] = (n[r.action.kind] ?? 0) + 1;
  return n;
};
const alerts = () =>
  lines
    .map((l) => JSON.parse(l) as { alert?: string; severity?: string })
    .filter((l) => l.alert && l.severity)
    .map((l) => l.alert as string);

/** The node as the keeper sees it. On chain 8453 nodes suggest no tip. anvil always suggests 1 gwei, fifty times the price of gas, and
 *  fills it in when viem asks for that (eth_fillTransaction); without that method viem works the fees out by itself. */
const withoutTip = (rpc: string) =>
  Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(q) {
      type Call = { id: number; method: string };
      type Answer = { id: number; result?: unknown; error?: unknown };
      const body = (await q.json()) as Call | Call[];
      const answer = (await (
        await fetch(rpc, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      ).json()) as Answer | Answer[];
      const methods = new Map([body].flat().map((x) => [x.id, x.method]));
      calls += methods.size;
      const change = (a: Answer): Answer => {
        switch (methods.get(a.id)) {
          case "eth_maxPriorityFeePerGas":
            return { ...a, result: "0x0" };
          case "eth_fillTransaction":
            return {
              ...a,
              result: undefined,
              error: { code: -32_601, message: "the method eth_fillTransaction does not exist" },
            };
          default:
            return a;
        }
      };
      return Response.json(Array.isArray(answer) ? answer.map(change) : change(answer));
    },
  });

beforeAll(async () => {
  chain = await startAnvil(PORT, T0, [
    "--disable-min-priority-fee",
    "--block-base-fee-per-gas",
    String(BASE_FEE),
  ]);
  await chain.at(T0 + 1);
  const factory = await deployLocal(chain.rpc, STOCKS, { CLOSARI_LOCAL_PROFILE: "launch" });
  c = await discoverContracts(chain.client, factory);
  usdg = await read<Address>(c.pool, housePoolAbi, "USDG");
  tokens = Object.values(await tickerTokens(chain.client, c.allowList));
  // What the launch manifest says, set the short way: whatever the profile holds, this test is about these values.
  const lock = await read<Address>(factory, marketFactoryAbi, "timelock");
  await chain.test.impersonateAccount({ address: lock });
  await chain.test.setBalance({ address: lock, value: 10n ** 18n });
  await write(lock, factory, marketFactoryAbi, "setTemplate", [[0], []]);
  await write(lock, factory, marketFactoryAbi, "setListingBounty", [10_000n]);
  await write(lock, c.oracle, settlementOracleAbi, "setBounties", [20_000n, 10_000n]);
  for (const t of tokens) {
    const a = await read<Record<string, unknown>>(c.allowList, stockTokenAllowListAbi, "asset", [
      t,
    ]);
    await write(lock, c.allowList, stockTokenAllowListAbi, "setAsset", [
      t,
      { ...a, budgetAbove: BUDGET, budgetRange: BUDGET },
    ]);
  }
  for (const a of [TRADER, acct(0)])
    await write(acct(0), usdg, usdgAbi, "mint", [a.address, 1_000_000_000n]);
  await write(acct(0), usdg, usdgAbi, "approve", [c.router, 2n ** 255n]);
  await write(acct(0), c.router, feeRouterAbi, "fundBounty", [5_000_000n]);
  await chain.test.setBalance({ address: acct(4).address, value: WALLET });
  node = withoutTip(chain.rpc);
  keeper = await createKeeper(
    loadConfig({
      RPC_URL: `http://127.0.0.1:${node.port}`,
      KEEPER_PRIVATE_KEY: keyOf(4),
      FACTORY_ADDRESS: factory,
      MOCK_ROUNDS: "true",
      MAX_FEE_GWEI: "1",
      MIN_BALANCE_WEI: String(RESERVE),
      BOUNTY_CLAIM_MIN: "200000",
    }),
    { rounds, log },
  );
}, 600_000);
afterAll(async () => {
  node?.stop(true);
  await chain?.stop();
});

test("the day before: the stocks that are not listed yet get one market each, and everything settles", async () => {
  await idle();
  expect((await markets(tokens[1] as Address, WED)).length).toBe(1);
  // A larger profile's pool goes down to 100 USDC through the withdrawal queue.
  const shares = await read<bigint>(c.pool, housePoolAbi, "balanceOf", [acct(0).address]);
  if (shares > 100_000_000n)
    await write(acct(0), c.pool, housePoolAbi, "requestWithdraw", [
      shares - 100_000_000n,
      acct(0).address,
    ]);
  await chain.at(T0 + 9 * 3_600 + settlement.SETTLE_DELAY + 5); // 16:05 ET
  await idle();
  await chain.at(T0 + 3 * 86_400); // Saturday
  await idle();
  expect(await read<bigint>(c.pool, housePoolAbi, "navInstant")).toBeLessThan(110_000_000n);
}, 300_000);

test("a day of all its markets, from the listing to the next one, for well under 0.0001 ETH a stock", async () => {
  for (const t of tokens) {
    const ms = await markets(t, MON);
    expect(ms.length).toBe(1);
    const cfg = await read<{ budget: bigint; edges: bigint[] }>(
      ms[0] as Address,
      iLMSRMarketAbi,
      "config",
    );
    expect([cfg.budget, cfg.edges.length]).toEqual([BUDGET, 1]);
    await write(TRADER, usdg, usdgAbi, "approve", [ms[0], 2n ** 255n]);
    for (const outcome of [0, 1])
      await write(TRADER, ms[0] as Address, iLMSRMarketAbi, "buy", [
        outcome,
        2_000_000n,
        2n ** 255n,
        2n ** 63n,
        zeroAddress,
      ]);
  }
  expect(await read<bigint>(c.pool, housePoolAbi, "reserved")).toBe(BigInt(N) * BUDGET);
  const before = await balance();
  const paid = await read<bigint>(usdg, usdgAbi, "balanceOf", [keeper.address]);
  await chain.at(T0 + 5 * 86_400 + 9 * 3_600 + settlement.SETTLE_DELAY + 5); // Monday 16:05 ET
  const rs = await idle();
  const spent = before - (await balance());

  expect(count(rs)).toMatchObject({
    settleClose: N,
    settle: N,
    distribute: N,
    sweep: N,
    claimMany: N,
    listDay: N,
    claimBounty: 1,
  });
  for (const t of tokens) expect((await markets(t, TUE)).length).toBe(1);
  // At rest, with the next day listed: 25 calls a second are what one address gets there, and a tick comes every 15 seconds.
  const before15 = calls;
  await keeper.tick();
  console.log(`a tick at rest: ${calls - before15} calls`);
  expect(calls - before15).toBeLessThan(25 * 15);
  // The bounties of the days so far, out of a fund of 5 USDC.
  expect(await read<bigint>(usdg, usdgAbi, "balanceOf", [keeper.address])).toBeGreaterThan(paid);

  // What each transaction asked to have in the wallet: its gas limit at the most it offers.
  let most = 0n;
  let gas = 0n;
  for (const r of rs)
    if (r.status === "sent" && r.hash) {
      const tx = await chain.client.getTransaction({ hash: r.hash });
      const asked = tx.gas * (tx.maxFeePerGas ?? 0n);
      if (asked > most) [most, gas] = [asked, tx.gas];
    }
  console.log(
    `a day of ${N} markets: ${Number(spent) / 1e18} ETH; the largest transaction: a limit of ${gas} gas, ${Number(most) / 1e18} ETH`,
    keeper.gasReport(),
  );
  expect(spent).toBeLessThan(BigInt(N) * 100_000_000_000_000n);
  // Also with the wallet down to its reserve, and at MAX_FEE_GWEI with a full one.
  expect(most).toBeLessThan(RESERVE);
  expect(gas * 1_000_000_000n).toBeLessThan(WALLET);
  expect(alerts()).toEqual([]);
}, 300_000);

test("the worst evening: 980 requests worth 10 USDC each are paid before the next day is listed, and the wallet carries it", async () => {
  // A stranger takes all the room that the cap leaves.
  const room =
    (await read<bigint>(c.pool, housePoolAbi, "depositCap")) -
    (await read<bigint>(c.pool, housePoolAbi, "navDeposit"));
  expect(room).toBeGreaterThan(9_800_000_000n);
  await write(acct(0), usdg, usdgAbi, "mint", [STRANGER.address, room]);
  await write(STRANGER, usdg, usdgAbi, "approve", [c.pool, room]);
  await write(STRANGER, c.pool, housePoolAbi, "deposit", [room, STRANGER.address, 0n]);
  await trade(TUE);
  const price = async (shares: bigint) =>
    (shares * (await read<bigint>(c.pool, housePoolAbi, "navInstant"))) /
    (await read<bigint>(c.pool, housePoolAbi, "totalSupply"));
  // The instant exit works while the markets trade.
  const had = await read<bigint>(usdg, usdgAbi, "balanceOf", [STRANGER.address]);
  await write(STRANGER, c.pool, housePoolAbi, "withdrawInstant", [
    20_000_000n,
    STRANGER.address,
    0n,
  ]);
  const got = (await read<bigint>(usdg, usdgAbi, "balanceOf", [STRANGER.address])) - had;
  expect(got).toBeGreaterThan(((await price(20_000_000n)) * 99n) / 100n);
  // Each to an address that has never held USDC: the dearest kind for the keeper.
  const shares =
    (10_020_000n * (await read<bigint>(c.pool, housePoolAbi, "totalSupply"))) /
    (await read<bigint>(c.pool, housePoolAbi, "navInstant"));
  expect(await price(shares)).toBeGreaterThanOrEqual(10_000_000n);
  const receiver = (i: number) => toHex(0x1000_0000n + BigInt(i), { size: 20 });
  for (let i = 0; i < REQUESTS; i++)
    await write(STRANGER, c.pool, housePoolAbi, "requestWithdraw", [shares, receiver(i)]);

  await chain.test.setBalance({ address: keeper.address, value: WALLET });
  await chain.at(T0 + 6 * 86_400 + 9 * 3_600 + settlement.SETTLE_DELAY + 5); // Tuesday 16:05 ET
  const rs = await idle();
  const spent = WALLET - (await balance());
  const order = rs.filter((r) => r.status === "sent").map((r) => r.action.kind);
  expect(order.lastIndexOf("sweep")).toBeLessThan(order.indexOf("processQueue"));
  expect(order.lastIndexOf("processQueue")).toBeLessThan(order.indexOf("listDay"));
  for (const t of tokens) expect((await markets(t, WED2)).length).toBe(1);
  for (const i of [0, REQUESTS - 1])
    expect(await read<bigint>(usdg, usdgAbi, "balanceOf", [receiver(i)])).toBeGreaterThan(
      9_900_000n,
    );
  const queue = rs.filter((r) => r.action.kind === "processQueue");
  const gas = queue.reduce((n, r) => n + (r.gasUsed ?? 0n), 0n);
  console.log(
    `${REQUESTS} requests: ${gas} gas in ${queue.length} transactions, ${gas / BigInt(REQUESTS)} each, ${Number(gas * BASE_FEE) / 1e18} ETH; the whole evening ${Number(spent) / 1e18} ETH`,
  );
  // Two such evenings in a row, and the third is announced before it begins (monitor.ts).
  expect(spent * 2n).toBeLessThan(WALLET - RESERVE);
}, 600_000);

test("at the reserve it goes on settling and listing, pays nobody, and says so", async () => {
  await trade(WED2);
  await chain.test.setBalance({ address: keeper.address, value: RESERVE - 1n });
  await chain.at(T0 + 7 * 86_400 + 9 * 3_600 + settlement.SETTLE_DELAY + 5); // Wednesday 16:05 ET
  const n = count(await idle());
  expect(n).toMatchObject({ settleClose: N, settle: N, distribute: N, sweep: N, listDay: N });
  expect([n.claimMany, n.claimBounty, n.claimTreasury]).toEqual([undefined, undefined, undefined]);
  expect([...new Set(alerts())]).toEqual(["balance"]);
}, 300_000);
