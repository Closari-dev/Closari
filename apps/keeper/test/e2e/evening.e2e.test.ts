// The evening of the launch in a pool of 100 USDC: a day of the launch's stocks reserves 12, and all markets together may reserve
// 20%. So the next day has room only after the last one is swept. Each test starts from the same Monday, 16:02 ET.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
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
import { type Contracts, discoverContracts, jsonLogger, revertName } from "@closari/service";
import {
  type Address,
  createWalletClient,
  type Hex,
  http,
  parseAbi,
  parseEventLogs,
  zeroAddress,
} from "viem";
import { foundry } from "viem/chains";
import assets from "../../../../contracts/config/assets.8453.json" with { type: "json" };
import { loadConfig } from "../../src/config.ts";
import type { ExecResult } from "../../src/executor.ts";
import { createKeeper, type Keeper, type KeeperOptions } from "../../src/keeper.ts";
import { MockRounds } from "../../src/mock-rounds.ts";
import { acct, type Chain, deployLocal, keyOf, startAnvil, tickerTokens } from "./anvil.ts";

const PORT = Number(process.env.KEEPER_TEST_RPC_PORT ?? 18_599) + 7;
const T0 = 1_795_608_000; // Wed 2026-11-25 07:00 ET
const [MON, TUE] = [20_787, 20_788];
const MONDAY = T0 + 5 * 86_400;
const BELL = MONDAY + 9 * 3_600; // 16:00 ET
const STOCKS = launch.LAUNCH_STOCKS.map((s) => s.ticker);
const N = STOCKS.length;
/** What the launch profile gives each market (DeployLocal reads the same file). */
const BUDGET = BigInt(assets.budget);
const [TRADER, STRANGER] = [acct(6), acct(8)];
const usdgAbi = parseAbi([
  "function mint(address to, uint256 amount)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);
const feedAbi = parseAbi(["function setRevertAll(bool v)"]);

let chain: Chain;
let c: Contracts;
let usdg: Address;
let tokens: Address[];
let factory: Address;
let monday: Hex;
let lines: { alert?: string; severity?: string; msg?: string }[] = [];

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
  } as never);
  const r = await chain.client.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${functionName} reverted`);
}
const markets = (t: Address, d: number) =>
  read<Address[]>(c.factory, marketFactoryAbi, "marketsOf", [t, d]);
const listed = async (d: number) =>
  (await Promise.all(tokens.map((t) => markets(t, d)))).filter((m) => m.length > 0).length;
const reserved = () => read<bigint>(c.pool, housePoolAbi, "reserved");
/** Why the factory refuses this stock's Tuesday to anybody who asks; null: it would take it. */
const refusal = (t: Address) =>
  chain.client
    .simulateContract({
      address: c.factory,
      abi: marketFactoryAbi,
      functionName: "listDay",
      args: [t, TUE],
      account: STRANGER.address,
    })
    .then(
      () => null,
      (e) => revertName(e),
    );

/** Closes 5% up, so no market ends in its tie band. */
const rounds = new MockRounds({ plan: (q) => ({ price8: (q.refPrice8 * 105n) / 100n }) });
const boot = (opts: KeeperOptions = {}) =>
  createKeeper(
    loadConfig({
      RPC_URL: chain.rpc,
      KEEPER_PRIVATE_KEY: keyOf(4),
      FACTORY_ADDRESS: factory,
      MOCK_ROUNDS: "true",
    }),
    { rounds, log: jsonLogger((l) => lines.push(JSON.parse(l)), "debug"), ...opts },
  );
/** Ticks, six seconds apart, until nothing has been sent for five of them. `fresh`: another keeper process for each tick. */
async function idle(
  o: { fresh?: KeeperOptions; keeper?: Keeper; until?: () => Promise<boolean> } = {},
) {
  let keeper = o.keeper ?? (await boot(o.fresh));
  const all: ExecResult[] = [];
  for (let quiet = 0; quiet < 5; ) {
    if (await o.until?.()) break;
    await chain.test.increaseTime({ seconds: 6 });
    await chain.test.mine({ blocks: 1 });
    if (o.fresh) keeper = await boot(o.fresh);
    const { results } = await keeper.tick();
    all.push(...results);
    quiet = results.some((x) => x.status === "sent") ? 0 : quiet + 1;
    if (all.length > 300) throw new Error("the keeper does not come to rest");
  }
  return all;
}
const sent = (rs: ExecResult[]) => rs.filter((r) => r.status === "sent").map((r) => r.action.kind);
const count = (kinds: string[]) => (k: string) => kinds.filter((x) => x === k).length;
const alerts = () => lines.filter((l) => l.alert && l.severity).map((l) => l.alert as string);

/** Somebody buys both sides in every market of Monday. */
async function trade() {
  await chain.at(MONDAY); // 07:00 ET
  for (const t of tokens) {
    const [m] = await markets(t, MON);
    await write(TRADER, usdg, usdgAbi, "approve", [m, 2n ** 255n]);
    for (const outcome of [0, 1])
      await write(TRADER, m as Address, iLMSRMarketAbi, "buy", [
        outcome,
        1_000_000n,
        2n ** 255n,
        2n ** 63n,
        zeroAddress,
      ]);
  }
}

beforeAll(async () => {
  chain = await startAnvil(PORT, T0);
  await chain.at(T0 + 1);
  factory = await deployLocal(chain.rpc, STOCKS, { CLOSARI_LOCAL_PROFILE: "launch" });
  c = await discoverContracts(chain.client, factory);
  usdg = await read<Address>(c.pool, housePoolAbi, "USDG");
  tokens = Object.values(await tickerTokens(chain.client, c.allowList));
  const lock = await read<Address>(factory, marketFactoryAbi, "timelock");
  await chain.test.impersonateAccount({ address: lock });
  await chain.test.setBalance({ address: lock, value: 10n ** 18n });
  await write(lock, factory, marketFactoryAbi, "setTemplate", [[0], []]);
  await write(lock, c.oracle, settlementOracleAbi, "setBounties", [20_000n, 10_000n]);
  for (const a of [TRADER, acct(0)])
    await write(acct(0), usdg, usdgAbi, "mint", [a.address, 1_000_000_000n]);
  await write(acct(0), usdg, usdgAbi, "approve", [c.router, 2n ** 255n]);
  await write(acct(0), c.router, feeRouterAbi, "fundBounty", [5_000_000n]);
  await idle();
  await chain.at(T0 + 9 * 3_600 + settlement.SETTLE_DELAY + 5); // Wednesday 16:05 ET
  await idle();
  await chain.at(T0 + 3 * 86_400); // Saturday: Monday can be listed
  await idle();
  expect((await read<number[]>(c.pool, housePoolAbi, "limits")).map(Number)).toEqual([
    500, 2_000, 25,
  ]);
  expect(await listed(MON)).toBe(N);
  expect(await reserved()).toBe(BigInt(N) * BUDGET);
  monday = await chain.test.snapshot();
}, 600_000);
beforeEach(async () => {
  await chain.test.revert({ id: monday });
  monday = await chain.test.snapshot();
  lines = [];
});
afterEach(() => {
  expect(alerts().filter((a) => a.startsWith("lateTrade"))).toEqual([]);
});
afterAll(async () => {
  await chain?.stop();
});

test("between the bell and the settlement nobody can list the next day, and the keeper sends nothing", async () => {
  await chain.at(BELL + 120);
  // Without a trade it is the day before, which has no result yet.
  for (const t of tokens) expect(await refusal(t)).toBe("PreviousDayNotFinal");
  expect(sent(await idle())).toEqual([]);
  await chain.test.revert({ id: monday });
  monday = await chain.test.snapshot();
  await trade();
  await chain.at(BELL + 120);
  for (const t of tokens) expect(await refusal(t)).toBe("SweepsPending");
  expect(sent(await idle())).toEqual([]);
  expect(await listed(TUE)).toBe(0);
}, 300_000);

test("a day that is settled and not swept leaves no room for all; the keeper sweeps every market before it lists one", async () => {
  await chain.at(BELL + settlement.SETTLE_DELAY + 5);
  const final = async () =>
    (
      await Promise.all(
        tokens.map((t) =>
          markets(t, MON).then(([m]) => read<number>(m as Address, iLMSRMarketAbi, "state")),
        ),
      )
    ).every((s) => Number(s) !== 0);
  // One action in each tick, and it stops between the settlement and the sweeps.
  const before = sent(await idle({ fresh: { tickBudgetMs: 1 }, until: final }));
  expect(count(before)("settle")).toBe(N);
  expect(count(before)("listDay")).toBe(0);
  // Whoever lists now takes what the limit leaves.
  const nav = await read<bigint>(c.pool, housePoolAbi, "navInstant");
  const room = Number((nav / 5n - (await reserved())) / BUDGET);
  expect(room).toBeLessThan(N);
  const refused: unknown[] = [];
  for (const t of tokens) {
    const why = await refusal(t);
    if (why === null) await write(STRANGER, c.factory, marketFactoryAbi, "listDay", [t, TUE]);
    else refused.push(why);
  }
  console.log(`settled and not swept: room for ${room} of ${N} in a pool of ${Number(nav) / 1e6}`);
  expect([await listed(TUE), refused.length]).toEqual([room, N - room]);
  // The keeper goes on: the sweeps make room for the rest.
  const after = sent(await idle());
  expect([count(after)("sweep"), count(after)("listDay")]).toEqual([N, N - room]);
  expect(after.lastIndexOf("sweep")).toBeLessThan(after.indexOf("listDay"));
  expect(await listed(TUE)).toBe(N);
  expect(await reserved()).toBe(BigInt(N) * BUDGET);
}, 300_000);

test("a new keeper process after every single transaction: each step once, and all stocks are listed", async () => {
  await trade();
  await chain.at(BELL + settlement.SETTLE_DELAY + 5);
  const rs = await idle({ fresh: { tickBudgetMs: 1 } });
  const kinds = sent(rs);
  for (const k of ["settleClose", "settle", "distribute", "sweep", "listDay"])
    expect([k, count(kinds)(k)]).toEqual([k, N]);
  expect(kinds.lastIndexOf("sweep")).toBeLessThan(kinds.indexOf("listDay"));
  expect(rs.filter((r) => r.status === "reverted" || r.status === "alert")).toEqual([]);
  expect(await listed(TUE)).toBe(N);
}, 600_000);

test("one stock cannot settle: the others are settled and swept at once, and listed as soon as it is void; it is reported", async () => {
  await trade();
  const bad = tokens[N - 1] as Address;
  const { clFeed } = await read<{ clFeed: Address }>(c.allowList, stockTokenAllowListAbi, "asset", [
    bad,
  ]);
  await chain.at(BELL + 60);
  await write(STRANGER, clFeed, feedAbi, "setRevertAll", [true]);
  await chain.at(BELL + settlement.SETTLE_DELAY + 5);
  // One process for the whole evening, and nobody helps it.
  const keeper = await boot();
  const early = sent(await idle({ keeper }));
  expect([count(early)("settleClose"), count(early)("sweep")]).toEqual([N - 1, N - 1]);
  expect(await reserved()).toBe(BUDGET);
  // Its market was traded and is not over, so the factory takes no new day from anybody, whatever the pool has room for.
  expect(count(early)("listDay")).toBe(0);
  expect(await refusal(tokens[0] as Address)).toBe("SweepsPending");
  await chain.at(BELL + 900);
  await idle({ keeper });
  const told = lines.filter((l) => l.alert?.startsWith(`noDayFinal:${bad}`));
  expect(told).toHaveLength(1);
  expect(told[0]).toMatchObject({ severity: "critical" });
  expect(told[0]?.msg).toContain(
    "its price feed has no round at or before the bell, or does not answer",
  );
  expect(told[0]?.msg).toContain("no stock's next day can be listed");
  console.log(told[0]?.msg);
  // Two hours after the bell the day is void without its feed. That makes the way free, 14 hours before the open.
  await chain.at(BELL + settlement.SETTLE_WINDOW + 5);
  const late = await idle({ keeper });
  const kinds = sent(late);
  expect([count(kinds)("voidExpired"), count(kinds)("sweep")]).toEqual([1, 1]);
  expect(kinds.lastIndexOf("sweep")).toBeLessThan(kinds.indexOf("listDay"));
  expect(await listed(TUE)).toBe(N - 1);
  // The stock itself has no price to start from: it is tried again, and listed when its feed answers.
  expect(
    late.some((r) => r.action.kind === "listDay" && r.action.token === bad && r.status === "retry"),
  ).toBe(true);
  await write(STRANGER, clFeed, feedAbi, "setRevertAll", [false]);
  await chain.at(BELL + settlement.SETTLE_WINDOW + 3_600);
  expect(count(sent(await idle({ keeper })))("listDay")).toBe(1);
  expect(await listed(TUE)).toBe(N);
}, 600_000);

test("the events say the same: no market of Tuesday was made while one of Monday was open", async () => {
  await trade();
  await chain.at(BELL + settlement.SETTLE_DELAY + 5);
  const from = await chain.client.getBlockNumber();
  await idle();
  const logs = await chain.client.getLogs({ address: c.pool, fromBlock: from });
  const seen = parseEventLogs({ abi: housePoolAbi, logs, eventName: ["Allocated", "Swept"] }).map(
    (l) => l.eventName,
  );
  expect([count(seen)("Swept"), count(seen)("Allocated")]).toEqual([N, N]);
  expect(seen.lastIndexOf("Swept")).toBeLessThan(seen.indexOf("Allocated"));
}, 300_000);
