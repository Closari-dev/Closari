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
    /** Ticks until this call has been sent, however many of them have nothing to do. */
    until: async (call: string) => {
      for (
        const end = Date.now() + 15_000;
        !chain.sent.some((x) => x.call === call);
        chain.now += 5
      ) {
        if (Date.now() > end) throw new Error(`${call} was never sent`);
        await keeper.tick();
        await Bun.sleep(20);
      }
    },
    /** Ticks until one has nothing to do. */
    quiet: async () => {
      while ((await keeper.tick()).results.length) chain.now += 5;
    },
  };
}
const refusal = { code: -32603, message: "Internal error at https://rpc.example/v2/k3yS3cr3t" };
const calls = (c: StubChain) => c.sent.map((x) => x.call);

describe("the heartbeat to an outside service", () => {
  test("a tick that did its work calls it; one that failed does not, and its own failure stops nothing", async () => {
    const asked: string[] = [];
    const heartbeatFetch = (async (url: string) => {
      asked.push(url);
      throw new TypeError(`no route to ${url}`);
    }) as unknown as typeof fetch;
    const url = "https://beat.example/T0k3n";
    const k = await start({ HEARTBEAT_URL: url }, { heartbeatFetch });
    k.chain.fail.eth_getBlockByNumber = refusal;
    await k.keeper.tick().catch(() => {});
    expect(asked).toEqual([]);
    k.chain.fail = {};
    await k.quiet();
    expect(asked).toEqual([url]);
    expect(k.lines.filter((l) => l.includes("heartbeat failed"))).toHaveLength(1);
    expect(k.lines.join()).not.toMatch(/T0k3n|beat\.example/);
  });
});

describe("event logs that cannot be read", () => {
  test("the known tokens' closes and markets still settle; one alert, over when the logs are back", async () => {
    const k = await start({}, { syncWaitMs: 200 });
    k.chain.now = -7_000;
    const trader = addr(0xbb01);
    // The logs may take longer than a tick waits for them.
    while (k.keeper.memory().markets === 0) await k.keeper.tick();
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
    // A read that began before can still end with the old refusal, or wait for its next try. Then a tick has nothing to do, and the
    // one after it reads again. So quiet() alone would stop too early here, on a busy computer above all.
    await k.until("claimMany");
    await k.quiet();
    expect(k.resolved()).toContain("logSyncFailed");
    expect(k.keeper.memory().doneDays).toBeGreaterThan(0);
  }, 30_000);

  test("the logs come back while an old read still fails: that tick pays nobody, a later one pays the trader once", async () => {
    // No tick waits for the logs, so the tick right after the outage never has them.
    const k = await start({}, { syncWaitMs: 0 });
    k.chain.now = -7_000;
    while (k.keeper.memory().markets === 0) await k.keeper.tick();
    k.chain.trade(addr(0xbb01));
    k.chain.fail.eth_getLogs = refusal;
    k.chain.now = 600;
    while (!calls(k.chain).includes("sweep")) await k.keeper.tick();
    await k.quiet();
    k.chain.fail.eth_getLogs = undefined;
    expect((await k.keeper.tick()).results).toEqual([]);
    // Nothing is given up meanwhile: the day does not count as finished while its logs are missing.
    expect(k.keeper.memory().doneDays).toBe(0);
    await k.until("claimMany");
    for (let i = 0; i < 5; i++) await k.keeper.tick();
    expect(calls(k.chain).filter((x) => x === "claimMany")).toHaveLength(1);
  }, 60_000);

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
    k.chain.now = -9_060;
    await k.keeper.tick(); // it looks up once which stock is behind each address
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
    // Twice, far enough apart that the trade's block is not among those that are read again.
    for (let i = 0; i < 2; i++) {
      await expect(k.keeper.tick()).rejects.toThrow("the sink is broken");
      k.chain.now += 1_000;
    }
    failing = false;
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

  test("on chain 8453 a keeper without a second RPC, START_BLOCK and MAX_FEE_GWEI does not start", async () => {
    const chain = new StubChain();
    chain.chainId = 8453;
    const e = await start({}, {}, chain).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ConfigError);
    expect((e as Error).message).toMatch(/RPC_URL_SECONDARY.*START_BLOCK.*MAX_FEE_GWEI/);
    expect((e as Error).message).not.toContain(chain.url);
    await start({ ...two(chain), START_BLOCK: "1", MAX_FEE_GWEI: "1" }, {}, chain);
  });
});

describe("a day that was not listed", () => {
  const FRI = D + 2; // the next session, an early close that this keeper lists
  const openOf = (dayId: number) =>
    (calendar.sessionFor(calendar.isoOf(dayId))?.openTs ?? 0) - CLOSE;

  test("alerts when listing ends with the last refusal, every hour until the bell, after a restart too", async () => {
    const chain = new StubChain();
    const k = await start({}, {}, chain);
    chain.refuse.listDay = "NoMarketsOpened";
    for (let i = 0; i < 16; i++) {
      await k.keeper.tick();
      chain.now += 300;
    }
    const lines = () => k.lines.map((l) => JSON.parse(l));
    const small = lines().find((l) => l.alert === `poolTooSmall:${FRI}`);
    expect(small?.msg).toContain("too small");
    chain.now = openOf(FRI) - 3_600 - 5;
    await k.keeper.tick();
    const key = `dayNotListed:${T}:${FRI}`;
    expect(k.keys()).not.toContain(key);
    chain.now = openOf(FRI) - 3_600;
    await k.keeper.tick();
    expect(lines().find((l) => l.alert === key)).toMatchObject({
      severity: "critical",
      lastRefusal: "NoMarketsOpened",
      msg: expect.stringContaining("deposit, or lower the budgets"),
    });
    // The alert about the pool is over, since nothing can be tried any more; this one is not.
    expect(k.resolved()).toContain(`poolTooSmall:${FRI}`);
    expect(k.resolved()).not.toContain(key);
    chain.now += 3_600;
    await k.keeper.tick();
    expect(k.keys().filter((x) => x === key)).toHaveLength(2);

    const again = await start({}, {}, chain);
    await again.keeper.tick();
    expect(again.keys()).toContain(key);

    // After the bell the day is over, listed or not.
    chain.now = (calendar.sessionFor(calendar.isoOf(FRI))?.closeTs ?? 0) - CLOSE + 5;
    await k.keeper.tick();
    expect(k.keys().filter((x) => x === key)).toHaveLength(2);
  }, 60_000);

  test("a day that was listed raises nothing", async () => {
    const k = await start();
    await k.quiet();
    k.chain.now = openOf(FRI) - 3_600;
    await k.keeper.tick();
    expect(k.keys().filter((x) => x.startsWith("dayNotListed"))).toEqual([]);
  }, 30_000);
});

describe("an old traded market that was never swept", () => {
  const LATER = 40 * DAY;
  /** Day D has a traded market and was forgotten for forty days; `others` are tokens that TOKENS leaves out. */
  async function start40DaysLater(env: Record<string, string> = {}, tokens = [T1]) {
    const chain = new StubChain(tokens);
    const d = chain.day(tokens.at(-1));
    chain.trade(addr(0xbb01), d, 5_000n);
    chain.now = LATER;
    const k = await start({ START_BLOCK: "1", ...env }, {}, chain);
    const ticks = async (n: number, seconds = 5) => {
      for (let i = 0; i < n; i++) {
        await k.keeper.tick();
        chain.now += seconds;
      }
    };
    return { ...k, d, ticks };
  }
  const blocked = (k: { keys: () => string[] }) =>
    k.keys().filter((x) => x.startsWith("marketNotSwept"));

  test("is found by going back day by day, expired, settled and swept; then days are listed again", async () => {
    const k = await start40DaysLater();
    await k.ticks(12);
    expect(k.d.live).toBe(false);
    expect(calls(k.chain).slice(0, 3)).toEqual(["voidExpired", "settleMarkets", "sweep"]);
    expect(calls(k.chain)).toContain("listDay");
    expect(k.keeper.memory().oldDays).toBe(0);
    expect(blocked(k)).toEqual([]);
  }, 60_000);

  test("is found when it is another token's than those in TOKENS", async () => {
    const k = await start40DaysLater({ TOKENS: T }, [T1, addr(0xa2)]);
    await k.ticks(12);
    expect(k.d.live).toBe(false);
    expect(calls(k.chain)).toContain("listDay");
  }, 60_000);

  test("is named when it cannot be swept, until it is", async () => {
    const k = await start40DaysLater();
    k.chain.refuse.sweep = "NotFinal";
    await k.ticks(10);
    expect(blocked(k)).toEqual([]);
    await k.ticks(3, 300);
    const key = `marketNotSwept:${getAddress(k.d.market)}`;
    expect(blocked(k)).toEqual([key]);
    k.chain.refuse.sweep = undefined;
    await k.ticks(3, 1_800);
    expect(k.d.live).toBe(false);
    expect(k.resolved()).toContain(key);
  }, 60_000);

  test("one that no day has is reported without a name, and searched for again after an hour", async () => {
    const k = await start40DaysLater();
    k.d.live = false;
    k.chain.ghosts = 1;
    await k.ticks(8);
    expect(blocked(k)).toEqual(["marketNotSwept"]);
    // The snapshot itself asks for a few days every tick; the search is what comes on top of that.
    const perTick = async () => {
      const before = k.chain.reads.session ?? 0;
      await k.ticks(1);
      return (k.chain.reads.session ?? 0) - before;
    };
    const resting = await perTick();
    k.chain.now += 3_600;
    expect(await perTick()).toBeGreaterThan(resting);
    k.chain.ghosts = 0;
    await k.ticks(1);
    expect(k.resolved()).toContain("marketNotSwept");
  }, 60_000);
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
