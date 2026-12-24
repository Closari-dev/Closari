// The opening weeks: one market a stock of 3 USDG each, a pool of 100 USDG, a bounty fund of 5 USDG and a keeper with 0.003 ETH, at the
// price of gas on chain 4663 in December 2026. What a day costs, and what one transaction asks to have in the wallet.
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  feeRouterAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  marketFactoryAbi,
  settlement,
  settlementOracleAbi,
  stockTokenAllowListAbi,
} from "@closari/core";
import { type Contracts, discoverContracts, jsonLogger } from "@closari/service";
import { type Address, createWalletClient, http, parseAbi, zeroAddress } from "viem";
import { foundry } from "viem/chains";
import { loadConfig } from "../../src/config.ts";
import type { ExecResult } from "../../src/executor.ts";
import { createKeeper, type Keeper } from "../../src/keeper.ts";
import { MockRounds } from "../../src/mock-rounds.ts";
import { acct, type Chain, deployLocal, keyOf, startAnvil, tickerTokens } from "./anvil.ts";

const PORT = Number(process.env.KEEPER_TEST_RPC_PORT ?? 18_599) + 7;
const T0 = 1_795_608_000; // Wed 2026-11-25 07:00 ET
const [WED, MON, TUE] = [20_782, 20_787, 20_788];
const STOCKS = ["NVDA", "TSLA", "PLTR"];
const BASE_FEE = 20_000_000n; // 0.02 gwei
const WALLET = 3_000_000_000_000_000n; // 0.003 ETH
const RESERVE = 500_000_000_000_000n; // MIN_BALANCE_WEI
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
const TRADER = acct(6);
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
    if (all.length > 200) throw new Error("the keeper does not come to rest");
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

/** The node as the keeper sees it. On chain 4663 nodes suggest no tip. anvil always suggests 1 gwei, fifty times the price of gas, and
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
      { ...a, budgetAbove: 3_000_000n, budgetRange: 3_000_000n },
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
      RESERVED_ALERT_BPS: "4500",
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
  // A larger profile's pool goes down to 100 USDG through the withdrawal queue.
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

test("a day of three markets, from the listing to the next one, for well under 0.0003 ETH", async () => {
  for (const t of tokens) {
    const ms = await markets(t, MON);
    expect(ms.length).toBe(1);
    const cfg = await read<{ budget: bigint; edges: bigint[] }>(
      ms[0] as Address,
      iLMSRMarketAbi,
      "config",
    );
    expect([cfg.budget, cfg.edges.length]).toEqual([3_000_000n, 1]);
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
  expect(await read<bigint>(c.pool, housePoolAbi, "reserved")).toBe(9_000_000n);
  const before = await balance();
  const paid = await read<bigint>(usdg, usdgAbi, "balanceOf", [keeper.address]);
  await chain.at(T0 + 5 * 86_400 + 9 * 3_600 + settlement.SETTLE_DELAY + 5); // Monday 16:05 ET
  const rs = await idle();
  const spent = before - (await balance());

  expect(count(rs)).toMatchObject({
    settleClose: 3,
    settle: 3,
    distribute: 3,
    sweep: 3,
    claimMany: 3,
    listDay: 3,
    claimBounty: 1,
  });
  for (const t of tokens) expect((await markets(t, TUE)).length).toBe(1);
  // The bounties of the days so far, out of a fund of 5 USDG.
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
    `a day of three markets: ${Number(spent) / 1e18} ETH; the largest transaction: a limit of ${gas} gas, ${Number(most) / 1e18} ETH`,
    keeper.gasReport(),
  );
  expect(spent).toBeLessThan(300_000_000_000_000n);
  // Also with the wallet down to its reserve, and at MAX_FEE_GWEI with a full one.
  expect(most).toBeLessThan(RESERVE);
  expect(gas * 1_000_000_000n).toBeLessThan(WALLET);
  expect(alerts()).toEqual([]);
}, 300_000);

test("at the reserve it goes on settling and listing, pays nobody, and says so", async () => {
  for (const t of tokens) {
    const m = (await markets(t, TUE))[0] as Address;
    await write(TRADER, usdg, usdgAbi, "approve", [m, 2n ** 255n]);
    await write(TRADER, m, iLMSRMarketAbi, "buy", [
      0,
      1_000_000n,
      2n ** 255n,
      2n ** 63n,
      zeroAddress,
    ]);
  }
  await chain.test.setBalance({ address: keeper.address, value: RESERVE - 1n });
  await chain.at(T0 + 6 * 86_400 + 9 * 3_600 + settlement.SETTLE_DELAY + 5); // Tuesday 16:05 ET
  const n = count(await idle());
  expect(n).toMatchObject({ settleClose: 3, settle: 3, distribute: 3, sweep: 3, listDay: 3 });
  expect([n.claimMany, n.claimBounty, n.claimTreasury]).toEqual([undefined, undefined, undefined]);
  expect([...new Set(alerts())]).toEqual(["balance"]);
}, 300_000);
