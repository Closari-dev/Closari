import { afterEach, describe, expect, test } from "bun:test";
import { calendar } from "@closari/core";
import { createAlerts, jsonLogger } from "@closari/service";
import { getAddress } from "viem";
import { ConfigError, loadConfig } from "../../src/config.ts";
import { createKeeper, type KeeperOptions } from "../../src/keeper.ts";
import { addr, CLOSE, D, T1 } from "./fixtures.ts";
import { FACTORY, StubChain } from "./stub-chain.ts";

const DAY = 86_400;
const T = getAddress(T1);
const chains: StubChain[] = [];
afterEach(() => {
  for (const c of chains.splice(0)) c.stop();
});

async function start(
  env: Record<string, string> = {},
  opts: KeeperOptions = {},
  chain = new StubChain(),
) {
  chains.push(chain);
  if (chain.now === 0) chain.now = 600;
  const lines: string[] = [];
  const log = jsonLogger((l) => lines.push(l), "debug");
  const alerts = createAlerts({ log, clock: () => chain.now });
  const keeper = await createKeeper(
    loadConfig(
      {
        RPC_URL: chain.url,
        KEEPER_PRIVATE_KEY: `0x${"11".repeat(32)}`,
        FACTORY_ADDRESS: FACTORY,
        LIST_EARLY_CLOSE: "true",
        ...env,
      },
      () => {},
    ),
    { log, alerts, ...opts },
  );
  return {
    chain,
    keeper,
    alerts,
    lines,
    keys: () => alerts.sent.map((a) => a.key),
    resolved: () =>
      lines
        .map((l) => JSON.parse(l))
        .filter((l) => l.msg === "alert resolved")
        .map((l) => l.alert),
    /** Ticks until one has nothing to do. */
    quiet: async () => {
      while ((await keeper.tick()).results.length) chain.now += 5;
    },
  };
}
const refusal = { code: -32603, message: "Internal error at https://rpc.example/v2/k3yS3cr3t" };
const calls = (c: StubChain) => c.sent.map((x) => x.call);

describe("event logs that cannot be read", () => {
  test("the known tokens' closes and markets still settle; one alert, over when the logs are back", async () => {
    const k = await start({}, { syncWaitMs: 200 });
    k.chain.now = -7_000;
    const trader = addr(0xbb01);
    await k.keeper.tick(); // learns the token
    k.chain.trade(trader);
    k.chain.fail.eth_getLogs = refusal;
    k.chain.now = 600;
    // viem asks a few times before it gives a read up, in the background of several ticks.
    for (let i = 0; i < 30 && !k.keys().includes("logSyncFailed"); i++) {
      await k.keeper.tick();
      k.chain.now += 10;
    }
    for (let i = 0; i < 3; i++) await k.keeper.tick();
    expect(calls(k.chain).slice(0, 3)).toEqual(["settleClose", "settleMarkets", "sweep"]);
    expect(k.keys().filter((x) => x === "logSyncFailed")).toHaveLength(1);
    expect(k.lines.join()).not.toContain("k3yS3cr3t");
    // The trader is not known, so nothing is claimed, and the day is not taken for finished.
    expect(calls(k.chain)).not.toContain("claimMany");
    expect(k.keeper.memory().doneDays).toBe(0);
    k.chain.fail.eth_getLogs = undefined;
    await k.quiet();
    expect(calls(k.chain)).toContain("claimMany");
    expect(k.resolved()).toContain("logSyncFailed");
    expect(k.keeper.memory().doneDays).toBeGreaterThan(0);
  }, 30_000);

  test("with TOKENS set, a keeper that never read a log settles the day", async () => {
    const chain = new StubChain();
    chain.fail.eth_getLogs = refusal;
    const k = await start({ TOKENS: T }, { syncWaitMs: 200 }, chain);
    for (let i = 0; i < 3; i++) await k.keeper.tick();
    expect(calls(k.chain).slice(0, 3)).toEqual(["settleClose", "settleMarkets", "sweep"]);
    expect(k.keys()).not.toContain("noTokens");
  }, 30_000);

  test("a page that hangs does not hold up a close", async () => {
    const k = await start({ TOKENS: T }, { syncWaitMs: 100 });
    // Every page is refused for its size: the pager pauses and halves for many seconds.
    k.chain.fail.eth_getLogs = { code: -32005, message: "query returned more than 10000 results" };
    const t0 = performance.now();
    await k.keeper.tick();
    expect(performance.now() - t0).toBeLessThan(2_000);
    expect(calls(k.chain)).toEqual(["settleClose"]);
  }, 30_000);

  test("no token at all: an alert every hour until one is known", async () => {
    const k = await start({ START_BLOCK: "9000" });
    k.chain.now = -900;
    await k.keeper.tick();
    await k.keeper.tick();
    expect(k.keys()).toEqual(["noTokens"]);
    k.chain.now += 3_600;
    await k.keeper.tick();
    expect(k.keys().filter((x) => x === "noTokens")).toHaveLength(2);
    k.chain.setListed(true);
    await k.keeper.tick();
    expect(k.resolved()).toContain("noTokens");
  }, 30_000);
});

describe("the snapshot's reads", () => {
  test("are all of the tick's head block, and no more run at once than one batch holds", async () => {
    const tokens = Array.from({ length: 8 }, (_, i) => addr(0xa1 + i));
    const k = await start({ RPC_BATCH_SIZE: "20" }, {}, new StubChain(tokens));
    k.chain.now = -9_000; // nothing to send: every eth_call is the snapshot's
    k.chain.readMs = 2;
    k.chain.blocksRead.clear();
    k.chain.peak = 0;
    const r = await k.keeper.tick();
    expect([...k.chain.blocksRead]).toEqual([`0x${r.block.toString(16)}`]);
    expect(k.chain.peak).toBeGreaterThan(1);
    expect(k.chain.peak).toBeLessThanOrEqual(20);
  }, 30_000);

  test("a market whose claims cannot be read loses neither the tick nor its traders", async () => {
    const other = addr(0xa2);
    const k = await start({}, {}, new StubChain([T1, other]));
    for (const t of [T1, other]) k.chain.trade(addr(0xbb01), k.chain.day(t));
    const broken = k.chain.day(T1);
    k.chain.unreadableClaims = broken.market;
    for (let i = 0; i < 6; i++) {
      await k.keeper.tick();
      k.chain.now += 5;
    }
    expect(k.chain.day(other).claimable.size).toBe(0);
    expect(broken.live).toBe(false);
    expect(broken.claimable.size).toBe(1);
    expect(k.lines.join()).toContain("payouts not read");
    k.chain.unreadableClaims = null;
    await k.quiet();
    expect(broken.claimable.size).toBe(0);
  }, 30_000);
});

describe("the monitor", () => {
  test("runs when a step before it threw, and the tick still fails", async () => {
    const k = await start();
    k.chain.now = 900;
    // There is a snapshot, and the step after it throws.
    const boom = new Error("boom");
    const resolve = k.alerts.resolve;
    k.alerts.resolve = (code, ...rest) => {
      if (code === "noTokens") throw boom;
      resolve(code, ...rest);
    };
    await expect(k.keeper.tick()).rejects.toBe(boom);
    expect(k.keys()).toEqual([`noDayFinal:${T}:${D}`]);
  }, 30_000);

  test("trades of a tick whose monitor threw are checked by the next run", async () => {
    const k = await start();
    k.chain.now = -7_000;
    await k.keeper.tick();
    // One minute after the halt (ten minutes before the bell), a trade.
    k.chain.now = -540;
    k.chain.trade(addr(0xbb01));
    const raise = k.alerts.raise;
    let failing = true;
    k.alerts.raise = (code, ...rest) => {
      if (code === "lateTrade" && failing) throw new Error("the sink is broken");
      return raise(code, ...rest);
    };
    await expect(k.keeper.tick()).rejects.toThrow("the sink is broken");
    failing = false;
    // Long after, when the trade's block is no longer read again.
    k.chain.now += 1_000;
    await k.keeper.tick();
    expect(k.keys().filter((x) => x.startsWith("lateTrade:"))).toHaveLength(1);
  }, 30_000);
});

describe("two RPCs", () => {
  const two = (chain: StubChain) => ({ RPC_URL_SECONDARY: chain.secondaryUrl });

  test("the primary goes down: reads and sends go to the second one, and an alert says so", async () => {
    const chain = new StubChain();
    const k = await start(two(chain), {}, chain);
    chain.now = -7_000;
    await k.keeper.tick();
    chain.down.add("primary");
    chain.now = 600;
    await k.quiet();
    expect(calls(chain).slice(0, 3)).toEqual(["settleClose", "settleMarkets", "sweep"]);
    expect(k.keys()).toContain("rpcDown:primary");
    chain.down.clear();
    await k.keeper.tick();
    expect(k.resolved()).toContain("rpcDown:primary");
  }, 60_000);

  test("it starts with the primary down, and fails when both are", async () => {
    const chain = new StubChain();
    chain.down.add("primary");
    const k = await start(two(chain), {}, chain);
    await k.keeper.tick();
    expect(calls(chain)).toEqual(["settleClose"]);
    chain.down.add("secondary");
    await expect(k.keeper.tick()).rejects.toThrow();
  }, 60_000);

  test("two RPCs of different chains are refused", async () => {
    const other = new StubChain();
    other.chainId = 1;
    chains.push(other);
    const e = await start({ RPC_URL_SECONDARY: other.url }).catch((x: unknown) => x);
    expect((e as Error).message).toBe(
      "keeper configuration: the two RPCs serve different chains (31337, 1)",
    );
  });

  test("on chain 4663 a keeper without a second RPC and START_BLOCK does not start", async () => {
    const chain = new StubChain();
    chain.chainId = 4663;
    const e = await start({}, {}, chain).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ConfigError);
    expect((e as Error).message).toMatch(/RPC_URL_SECONDARY.*START_BLOCK/);
    expect((e as Error).message).not.toContain(chain.url);
    await start({ ...two(chain), START_BLOCK: "1" }, {}, chain);
  });
});

describe("a keeper that runs for months", () => {
  test("what it remembers does not grow with the days", async () => {
    const chain = new StubChain();
    const k = await start({ CLAIM_MAX_AGE_DAYS: "20" }, {}, chain);
    const sizes: Record<string, number>[] = [];
    let settled = 0;
    let dayId = D;
    // The calendar's sessions from day D on, each traded by five new accounts.
    for (; settled < 45; dayId++) {
      const s = calendar.sessionFor(calendar.isoOf(dayId));
      if (!s) continue;
      chain.now = s.closeTs - CLOSE - 7_000;
      for (let i = 0; i < 5; i++)
        chain.trade(addr(0xbb_0000 + dayId * 8 + i), chain.day(T1, dayId));
      chain.deferWithdrawal(addr(0xcc_0000 + dayId));
      await k.keeper.tick();
      chain.now = s.closeTs - CLOSE + 600;
      chain.round = s.closeTs - 60;
      await k.quiet();
      expect(chain.day(T1, dayId).live).toBe(false);
      settled++;
      sizes.push(k.keeper.memory());
    }
    const early = sizes.slice(10, 20);
    const late = sizes.slice(-10);
    for (const key of Object.keys(sizes[0] ?? {})) {
      const most = (xs: typeof sizes) => Math.max(...xs.map((x) => x[key] ?? 0));
      expect([key, most(late) <= most(early)]).toEqual([key, true]);
      expect([key, most(late) <= 60]).toEqual([key, true]);
    }
    expect(chain.now).toBeGreaterThan(60 * DAY);
  }, 120_000);
});
