import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  marketFactoryAbi,
  settlement,
  settlementOracleAbi,
} from "@closari/core";
import { type Contracts, discoverContracts, jsonLogger } from "@closari/service";
import { type Address, createWalletClient, http, parseAbi } from "viem";
import { foundry } from "viem/chains";
import { mockProxyAbi } from "../../src/abis.ts";
import { type KeeperConfig, loadConfig } from "../../src/config.ts";
import type { ExecResult } from "../../src/executor.ts";
import { createKeeper, type Keeper } from "../../src/keeper.ts";
import { MockRounds } from "../../src/mock-rounds.ts";
import { acct, type Chain, deployLocal, feedOf, keyOf, startAnvil, tickerTokens } from "./anvil.ts";

const PORT = Number(process.env.KEEPER_TEST_RPC_PORT ?? 18599);
const T0 = 1_795_608_000; // Wed 2026-11-25 12:00 UTC = 07:00 ET
const TICKERS = ["NVDA", "TSLA", "SPY"];
const DAY = {
  WED: 20782,
  FRI: 20784,
  MON: 20787,
  TUE: 20788,
  WED2: 20789,
  THU: 20790,
  FRI2: 20791,
};
const usdgAbi = parseAbi([
  "function mint(address to, uint256 amount)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function setFrozen(address account, bool v)",
]);

let chain: Chain;
let c: Contracts;
let usdg: Address;
const tokens: Record<string, Address> = {};
const rounds = new MockRounds();
const lines: string[] = [];
const log = jsonLogger((l) => lines.push(l), "debug");
let primary: Keeper;
let spare: Keeper | undefined;
let restarted: Keeper | undefined;
const TRADER_A = acct(6);
const TRADER_B = acct(7);
const LP = acct(8);
const RECEIVER = acct(9);
const FUNDER = acct(3);

const wallet = (a: ReturnType<typeof acct>) =>
  createWalletClient({ account: a, chain: foundry, transport: http(chain.rpc) });
const read = <T>(address: Address, abi: unknown, functionName: string, args: unknown[] = []) =>
  chain.client.readContract({ address, abi, functionName, args } as never) as Promise<T>;
async function write(
  a: ReturnType<typeof acct>,
  address: Address,
  abi: unknown,
  functionName: string,
  args: unknown[],
) {
  // A fixed limit: anvil's estimate for a buy can fall ~10% short (a storage write that depends on the block time).
  const hash = await wallet(a).writeContract({
    address,
    abi,
    functionName,
    args,
    gas: 5_000_000n,
  } as never);
  const r = await chain.client.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${functionName} reverted`);
}

const cfgFor = (i: number, extra: Partial<KeeperConfig> = {}): KeeperConfig => ({
  ...loadConfig({
    RPC_URL: chain.rpc,
    KEEPER_PRIVATE_KEY: keyOf(i),
    FACTORY_ADDRESS: c.factory,
    MOCK_ROUNDS: "true",
    BOUNTY_CLAIM_MIN: "1",
    LOG_CHUNK_BLOCKS: "5000",
  }),
  ...extra,
});

/** Seconds after the bell at which settlement has just opened: the earliest valid second is closeTs + 301 (C31). */
const OPENS = settlement.SETTLE_DELAY + 5;

/** Chain time with nothing sent before the keeper counts as idle: longer than the spare's 20 s delay, which leaves
 *  a gap between its own close and the settlement that becomes ready 20 s after it is seen. */
const QUIET = 24;

/** Ticks until nothing has been sent for QUIET seconds of chain time, moving the clock 6 s between ticks. */
async function idle(k: Keeper, max = 30): Promise<ExecResult[]> {
  const all: ExecResult[] = [];
  let quietSince: number | undefined;
  for (let i = 0; i < max + QUIET / 6 + 1; i++) {
    const r = await k.tick();
    all.push(...r.results);
    if (r.results.some((x) => x.status === "sent")) quietSince = undefined;
    else {
      quietSince ??= r.now;
      if (r.now - quietSince >= QUIET) return all;
    }
    await chain.test.increaseTime({ seconds: 6 });
    await chain.test.mine({ blocks: 1 });
  }
  throw new Error(`keeper did not go idle\n${lines.slice(-40).join("\n")}`);
}
const noAlerts = (rs: ExecResult[]) =>
  expect(
    rs
      .filter((r) => r.status === "alert" || r.status === "reverted")
      .map((r) => `${r.action.kind} ${r.errorName} ${r.error}`),
  ).toEqual([]);
const session = async (d: number) =>
  read<{ openTs: bigint; closeTs: bigint }>(c.calendar, exchangeCalendarAbi, "session", [d]).then(
    (s) => ({ openTs: Number(s.openTs), closeTs: Number(s.closeTs) }),
  );
const dayInfo = (t: Address, d: number) =>
  read<{ createdTs: bigint; markets: readonly Address[] }>(c.factory, marketFactoryAbi, "dayInfo", [
    t,
    d,
  ]);
const closeResult = (t: Address, d: number) =>
  read<{ price8: bigint; roundId: bigint; updatedAt: bigint; final_: boolean; dayVoid: number }>(
    c.oracle,
    settlementOracleAbi,
    "closeResult",
    [t, d],
  );
const voidReasonOf = (m: Address) =>
  read<readonly [number, number, readonly bigint[]]>(m, iLMSRMarketAbi, "finalInfo").then(
    (x) => x[1],
  );
const live = (m: Address) =>
  read<readonly [bigint, bigint, bigint, boolean, boolean]>(c.pool, housePoolAbi, "marketInfo", [
    m,
  ]).then((x) => x[3]);
const state = (m: Address) => read<number>(m, iLMSRMarketAbi, "state");
const markets = async (t: Address, d: number) =>
  (await dayInfo(t, d)).markets.filter((m) => m !== "0x0000000000000000000000000000000000000000");

async function buy(
  trader: ReturnType<typeof acct>,
  market: Address,
  outcome: number,
  shares: bigint,
  builder: Address = "0x0000000000000000000000000000000000000000",
) {
  await write(trader, usdg, usdgAbi, "approve", [market, 2n ** 255n]);
  await write(trader, market, iLMSRMarketAbi, "buy", [
    outcome,
    shares,
    2n ** 255n,
    2n ** 63n,
    builder,
  ]);
}

async function expectDayDone(d: number) {
  for (const t of Object.values(tokens)) {
    const r = await closeResult(t, d);
    expect(r.final_).toBe(true);
    for (const m of await markets(t, d)) {
      expect(await state(m)).not.toBe(0);
      expect(await live(m)).toBe(false);
      expect(await read<bigint>(m, iLMSRMarketAbi, "claimable", [TRADER_A.address])).toBe(0n);
      expect(await read<bigint>(m, iLMSRMarketAbi, "claimable", [TRADER_B.address])).toBe(0n);
    }
  }
}

beforeAll(async () => {
  chain = await startAnvil(PORT, T0);
  await chain.at(T0 + 1);
  const factory = await deployLocal(chain.rpc, TICKERS);
  c = await discoverContracts(chain.client, factory);
  usdg = await read<Address>(c.pool, housePoolAbi, "USDG");
  Object.assign(tokens, await tickerTokens(chain.client, c.allowList));
  expect(Object.keys(tokens).sort()).toEqual([...TICKERS].sort());
  for (const a of [TRADER_A, TRADER_B, LP, FUNDER])
    await write(acct(0), usdg, usdgAbi, "mint", [a.address, 1_000_000_000_000n]);
  await write(FUNDER, usdg, usdgAbi, "approve", [c.router, 2n ** 255n]);
  await write(FUNDER, c.router, feeRouterAbi, "fundBounty", [100_000_000n]);
  primary = await createKeeper(cfgFor(4), { rounds, log });
}, 600_000);

afterAll(async () => {
  const report = {
    primary: primary?.gasReport(),
    spare: spare?.gasReport(),
    restarted: restarted?.gasReport(),
  };
  await Bun.write(
    join(import.meta.dir, "..", "..", "gas-report.local.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  if (process.env.KEEPER_E2E_LOG)
    await Bun.write(process.env.KEEPER_E2E_LOG, `${lines.join("\n")}\n`);
  await chain?.stop();
});

describe("keeper on anvil over seven trading days", () => {
  test("Wednesday morning: the keeper lists the two tokens DeployLocal did not", async () => {
    noAlerts(await idle(primary));
    for (const t of Object.values(tokens))
      expect((await dayInfo(t, DAY.WED)).createdTs).toBeGreaterThan(0n);
  }, 300_000);

  test("trades, a deposit for an LP and a queued withdrawal to a receiver that is then frozen", async () => {
    for (const t of Object.values(tokens)) {
      const ms = await markets(t, DAY.WED);
      for (const m of ms.slice(0, 6)) {
        await buy(TRADER_A, m, 1, 20_000_000n, FUNDER.address); // with a builder
        await buy(TRADER_B, m, 0, 10_000_000n);
      }
    }
    // The pool takes deposits from its depositor only (the deployer here); the shares go to the LP.
    await write(acct(0), usdg, usdgAbi, "mint", [acct(0).address, 10_000_000_000n]);
    await write(acct(0), usdg, usdgAbi, "approve", [c.pool, 2n ** 255n]);
    await write(acct(0), c.pool, housePoolAbi, "deposit", [10_000_000_000n, LP.address, 0n]);
    const shares = await read<bigint>(c.pool, housePoolAbi, "balanceOf", [LP.address]);
    await write(LP, c.pool, housePoolAbi, "requestWithdraw", [shares / 2n, RECEIVER.address]);
    await write(acct(0), usdg, usdgAbi, "setFrozen", [RECEIVER.address, true]);
  }, 300_000);

  test("after the bell nothing settles until SETTLE_DELAY has passed: no plan, and the contract refuses", async () => {
    const s = await session(DAY.WED);
    await chain.at(s.closeTs + 5);
    const waiting = await primary.tick();
    expect(waiting.results.filter((r) => r.action.kind === "settleClose")).toEqual([]);
    const nvda = tokens.NVDA as Address;
    const early = await primary.execute({
      kind: "settleClose",
      token: nvda,
      dayId: DAY.WED,
      due: 0,
    });
    expect([early.status, early.errorName]).toEqual(["skipped", "TooEarly"]);
    for (const t of Object.values(tokens))
      expect((await closeResult(t, DAY.WED)).final_).toBe(false);
  }, 300_000);

  test("settlement opens: close, settle, distribute, sweep (untraded before traded), queue, then every payout", async () => {
    const s = await session(DAY.WED);
    await chain.at(s.closeTs + OPENS);
    const rs = await idle(primary);
    noAlerts(rs);
    for (const t of Object.values(tokens)) {
      const r = await closeResult(t, DAY.WED);
      expect([r.final_, r.dayVoid]).toEqual([true, 0]);
      expect(r.roundId).toBeGreaterThan(0n);
    }
    await expectDayDone(DAY.WED);
    const sent = rs.filter((r) => r.status === "sent");
    const idx = (pred: (r: ExecResult) => boolean) =>
      sent.map((r, i) => (pred(r) ? i : -1)).filter((i) => i >= 0);
    const distributes = idx((r) => r.action.kind === "distribute");
    const untraded = idx((r) => r.action.kind === "sweep" && !r.action.traded);
    const traded = idx((r) => r.action.kind === "sweep" && r.action.traded);
    expect(distributes.length).toBeGreaterThan(0);
    expect(Math.max(...distributes)).toBeLessThan(Math.min(...untraded, ...traded));
    expect(Math.max(...untraded)).toBeLessThan(Math.min(...traded));
    expect(idx((r) => r.action.kind === "claimMany").length).toBeGreaterThan(0);
    expect(await read<boolean>(c.pool, housePoolAbi, "maturedQueuePending")).toBe(false);
    expect(
      await read<bigint>(c.pool, housePoolAbi, "owedWithdrawal", [RECEIVER.address]),
    ).toBeGreaterThan(0n);
    expect(await read<bigint>(c.router, feeRouterAbi, "treasuryOwed")).toBe(0n);
    expect(await read<bigint>(c.router, feeRouterAbi, "bountyOwed", [primary.address])).toBe(0n);
    expect(await read<bigint>(usdg, usdgAbi, "balanceOf", [primary.address])).toBeGreaterThan(0n);
  }, 300_000);

  test("Friday is an early close and is not listed; the deferred LP payout is pushed after the unfreeze", async () => {
    await write(acct(0), usdg, usdgAbi, "setFrozen", [RECEIVER.address, false]);
    await chain.at(T0 + 2 * 86_400); // Fri 07:00 ET
    noAlerts(await idle(primary));
    for (const t of Object.values(tokens)) expect((await dayInfo(t, DAY.FRI)).createdTs).toBe(0n);
    expect(await read<bigint>(c.pool, housePoolAbi, "owedWithdrawal", [RECEIVER.address])).toBe(0n);
    expect(await read<bigint>(usdg, usdgAbi, "balanceOf", [RECEIVER.address])).toBeGreaterThan(0n);
  }, 300_000);

  test("Saturday: Monday is listed for every token", async () => {
    await chain.at(T0 + 3 * 86_400);
    noAlerts(await idle(primary));
    for (const t of Object.values(tokens))
      expect((await dayInfo(t, DAY.MON)).createdTs).toBeGreaterThan(0n);
  }, 300_000);

  test("Monday: the primary stops before the bell and the spare finishes the day; a duplicate is harmless", async () => {
    const s = await session(DAY.MON);
    await chain.at(s.openTs - 1_800); // trading ends when the session opens
    noAlerts(await idle(primary));
    for (const t of Object.values(tokens))
      await buy(TRADER_A, (await markets(t, DAY.MON))[0] as Address, 1, 5_000_000n);
    spare = await createKeeper(cfgFor(5, { actionDelaySeconds: 20 }), { rounds, log });
    await chain.at(s.closeTs + OPENS + 5);
    const early = await spare.tick();
    expect(early.results.filter((r) => r.action.kind === "settleClose")).toEqual([]);
    await chain.at(s.closeTs + OPENS + 20);
    const late = await idle(spare);
    noAlerts(late);
    // The spare covers the time-critical steps only: trader payouts (claimMany), like the queue, the treasury and LP
    // payouts, are left to the primary (planner.ts, `primary`). So the day is closed, settled and swept here...
    expect(late.filter((r) => r.action.kind === "claimMany")).toEqual([]);
    for (const t of Object.values(tokens)) {
      expect((await closeResult(t, DAY.MON)).final_).toBe(true);
      for (const m of await markets(t, DAY.MON)) {
        expect(await state(m)).not.toBe(0);
        expect(await live(m)).toBe(false);
      }
    }
    // ...and the winners are paid once the primary is back.
    noAlerts(await idle(primary));
    await expectDayDone(DAY.MON);
    const nvda = tokens.NVDA as Address;
    const dup = await primary.execute({ kind: "settleClose", token: nvda, dayId: DAY.MON, due: 0 });
    expect([dup.status, dup.errorName]).toEqual(["skipped", "AlreadyFinal"]);
    for (const t of Object.values(tokens))
      expect((await dayInfo(t, DAY.TUE)).createdTs).toBeGreaterThan(0n);
  }, 300_000);

  test("Tuesday: a close on the +150 bps strike voids that market and the range at TIE_ZONE; the rest resolve", async () => {
    const s = await session(DAY.TUE);
    const nvda = tokens.NVDA as Address;
    const ms = await markets(nvda, DAY.TUE);
    expect(ms.length).toBe(7);
    const strike = (
      await read<{ edges: readonly bigint[] }>(ms[3] as Address, iLMSRMarketAbi, "config")
    ).edges[0] as bigint;
    rounds.plan = (req) =>
      req.token.toLowerCase() === nvda.toLowerCase() && req.dayId === DAY.TUE
        ? { price8: strike }
        : undefined;
    await chain.at(s.openTs - 1_800); // trading ends when the session opens
    noAlerts(await idle(primary));
    for (const t of Object.values(tokens))
      await buy(TRADER_B, (await markets(t, DAY.TUE))[1] as Address, 0, 5_000_000n);
    await chain.at(s.closeTs + OPENS);
    noAlerts(await idle(primary));
    rounds.plan = undefined;
    const r = await closeResult(nvda, DAY.TUE);
    expect([r.final_, r.dayVoid, r.price8]).toEqual([true, 0, strike]);
    // The range's upper edge is the same +150 bps strike, so it ties too.
    for (const i of [3, 6]) {
      const m = ms[i] as Address;
      expect([await state(m), await voidReasonOf(m)]).toEqual([2, 3]);
    }
    for (const i of [0, 1, 2, 4, 5]) expect(await state(ms[i] as Address)).toBe(1);
    await expectDayDone(DAY.TUE);
  }, 300_000);

  test("Wednesday: every feed reverts: voidExpired voids the day, and Thursday is listed once they answer", async () => {
    const s = await session(DAY.WED2);
    await chain.at(s.openTs - 1_800); // trading ends when the session opens
    noAlerts(await idle(primary));
    for (const t of Object.values(tokens))
      await buy(TRADER_B, (await markets(t, DAY.WED2))[0] as Address, 1, 5_000_000n);
    const feeds = await Promise.all(
      Object.values(tokens).map((t) => feedOf(chain.client, c.allowList, t)),
    );
    for (const f of feeds) await write(acct(0), f, mockProxyAbi, "setRevertAll", [true]);
    await chain.at(s.closeTs + OPENS);
    const during = await idle(primary);
    noAlerts(during);
    expect(during.filter((r) => r.action.kind === "settleClose" && r.status === "sent")).toEqual(
      [],
    );
    expect(during.some((r) => r.noRound === true)).toBe(true);
    await chain.at(s.closeTs + 7_201 + 5);
    const unreadable = await idle(primary);
    // Thursday's listing reads the feed too: it is tried again later, with no alert for each try.
    noAlerts(unreadable);
    expect(
      new Set(
        unreadable
          .filter((r) => r.action.kind === "listDay")
          .map((r) => [r.status, r.errorName].join()),
      ),
    ).toEqual(new Set(["retry,FeedUnreadable"]));
    for (const f of feeds) await write(acct(0), f, mockProxyAbi, "setRevertAll", [false]);
    await chain.at(s.closeTs + 9_000); // past the wait before the next try
    noAlerts(await idle(primary));
    for (const t of Object.values(tokens))
      expect((await dayInfo(t, DAY.THU)).createdTs).toBeGreaterThan(0n);
    for (const t of Object.values(tokens)) {
      const r = await closeResult(t, DAY.WED2);
      expect([r.final_, r.dayVoid, r.roundId]).toEqual([true, 6, 0n]);
      for (const m of await markets(t, DAY.WED2)) expect(await state(m)).toBe(2);
    }
    await expectDayDone(DAY.WED2);
  }, 300_000);

  test("Thursday: a fresh keeper after a restart catches up a missed close", async () => {
    const s = await session(DAY.THU);
    await chain.at(s.closeTs + 2_400);
    restarted = await createKeeper(cfgFor(4), { rounds, log });
    noAlerts(await idle(restarted));
    await expectDayDone(DAY.THU);
    for (const t of Object.values(tokens))
      expect((await dayInfo(t, DAY.FRI2)).createdTs).toBeGreaterThan(0n);
  }, 300_000);
});
