// The cases of the independent review of the keeper (M8b Task 2): one per finding, on the real loop.
import { afterEach, describe, expect, test } from "bun:test";
import { ALERT_CODES, type AlertCode, createAlerts, jsonLogger } from "@closari/service";
import { liveView } from "@closari/service/testing";
import { getAddress } from "viem";
import { ConfigError, loadConfig } from "../../src/config.ts";
import { createKeeper, type KeeperOptions } from "../../src/keeper.ts";
import { addr, CLOSE, D, T1 } from "./fixtures.ts";
import { FACTORY, QUEUE_ITEM_GAS, StubChain } from "./stub-chain.ts";

const GWEI = 10n ** 9n;
const T = getAddress(T1);
const stops: (() => void)[] = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
});

/** An RPC in front of the stub with its own delay and its own idea of the time. */
function front(chain: StubChain, o: { ms?: () => number; now?: () => number | undefined }) {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    fetch: async (req) => {
      const text = await req.text();
      const ms = o.ms?.() ?? 0;
      if (ms) await Bun.sleep(ms);
      return Response.json(chain.answer(JSON.parse(text), o.now?.()));
    },
  });
  stops.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}`;
}
async function boot(chain: StubChain, env: Record<string, string> = {}, opts: KeeperOptions = {}) {
  stops.push(() => chain.stop());
  const lines: Record<string, unknown>[] = [];
  const log = jsonLogger((l) => lines.push(JSON.parse(l)), "debug");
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
  const severity = (key: string) => ALERT_CODES[key.split(":")[0] as AlertCode].severity;
  return {
    keeper,
    alerts,
    lines,
    keys: () => alerts.sent.map((a) => a.key),
    critical: () => alerts.sent.map((a) => a.key).filter((k) => severity(k) === "critical"),
    calls: () => chain.sent.map((x) => x.call),
    count: (call: string) => chain.sent.filter((x) => x.call === call).length,
  };
}
/** The wall clock of a chain that keeps the time, in milliseconds. */
const wallOf = (chain: StubChain) => () => (CLOSE + chain.now) * 1_000;

describe("C1: a node that answers but stands still", () => {
  test("the primary stands still: everything goes to the second RPC, and the day settles", async () => {
    const c = new StubChain();
    c.now = -600;
    let frozen: number | undefined;
    const k = await boot(c, {
      RPC_URL: front(c, { now: () => frozen }),
      RPC_URL_SECONDARY: c.secondaryUrl,
    });
    await k.keeper.tick();
    frozen = -100;
    for (c.now = 0; c.now <= 900; c.now += 60) await k.keeper.tick();
    expect(k.calls().slice(0, 3)).toEqual(["settleClose", "settleMarkets", "sweep"]);
  }, 30_000);

  test("the second RPC stands still: a primary that fails for a moment is not replaced by it", async () => {
    const c = new StubChain();
    c.chainId = 46630;
    c.now = -600;
    const env = { RPC_URL_SECONDARY: front(c, { now: () => -600 }) };
    const k = await boot(c, env, { now: wallOf(c) });
    await k.keeper.tick();
    c.now = 600;
    c.down.add("primary");
    // Only the old view answers: that is no tick, and nothing is sent on it.
    await expect(k.keeper.tick()).rejects.toThrow();
    await expect(k.keeper.execute({ kind: "claimTreasury", due: 0 })).rejects.toThrow();
    expect(k.critical()).toContain("headStale");
    expect(c.sent).toEqual([]);
    c.down.clear();
    expect((await k.keeper.tick()).now).toBe(CLOSE + 600);
    expect(k.calls()).toEqual(["settleClose"]);
  }, 30_000);

  test("a primary that needs longer than three seconds to say its head is passed over too", async () => {
    const c = new StubChain();
    let ms = 0;
    c.now = -600;
    const k = await boot(c, {
      RPC_URL: front(c, { ms: () => ms }),
      RPC_URL_SECONDARY: c.secondaryUrl,
    });
    await k.keeper.tick();
    ms = 4_000;
    c.now = 600;
    const t0 = performance.now();
    await k.keeper.tick();
    expect(k.calls()).toEqual(["settleClose"]);
    // One wait for the head, not one for each read.
    expect(performance.now() - t0).toBeLessThan(9_000);
  }, 40_000);

  test("both stand still: a critical alert on the wall clock after two minutes", async () => {
    const c = new StubChain();
    c.chainId = 46630;
    c.now = -600;
    let wall = (CLOSE - 600) * 1_000;
    const k = await boot(c, { RPC_URL_SECONDARY: c.secondaryUrl }, { now: () => wall });
    await k.keeper.tick();
    wall += 119_000;
    await k.keeper.tick();
    expect(k.keys()).not.toContain("headStale");
    wall += 2_000;
    await k.keeper.tick();
    expect(k.critical()).toContain("headStale");
    c.now += 125;
    await k.keeper.tick();
    expect(k.lines.some((l) => l.msg === "alert resolved" && l.alert === "headStale")).toBe(true);
  }, 30_000);
});

describe("I1: reading that takes longer than the tick", () => {
  test("thousands of winners hold up neither the sweep nor the next listing, and are paid in the end", async () => {
    const c = new StubChain();
    c.now = -7_000;
    const n = 6_000;
    const k = await boot(
      c,
      { RPC_URL: front(c, { ms: () => 15 }) },
      { tickBudgetMs: 1_000, syncWaitMs: 1_000 },
    );
    while (k.keeper.memory().markets === 0) await k.keeper.tick();
    for (let i = 0; i < n; i++) c.trade(addr(0x100000 + i));
    for (let i = 0; i < 90 && (k.keeper.memory().traders ?? 0) < n; i++) await k.keeper.tick();
    c.now = 310;
    for (let i = 0; i < 8; i++) {
      await k.keeper.tick();
      c.now += 5;
    }
    expect(k.calls()).toContain("listDay");
    // In the tick that sweeps, the payouts come after the sweep.
    expect(k.calls().indexOf("claimMany")).toBeGreaterThan(k.calls().indexOf("sweep"));
    for (let i = 0; i < 150 && c.day().claimable.size > 0; i++) {
      await k.keeper.tick();
      c.now += 5;
    }
    expect(c.day().claimable.size).toBe(0);
    await k.keeper.tick();
    await k.keeper.tick();
    expect(k.keeper.memory().doneDays).toBe(1);
  }, 120_000);

  test("when the snapshot alone outlasts the tick, one due step is still taken in each", async () => {
    const c = new StubChain();
    c.now = -600;
    let ms = 0;
    const k = await boot(c, { RPC_URL: front(c, { ms: () => ms }) }, { tickBudgetMs: 60 });
    await k.keeper.tick();
    ms = 25;
    c.now = 600;
    for (let i = 0; i < 4; i++) await k.keeper.tick();
    expect(k.calls().slice(0, 3)).toEqual(["settleClose", "settleMarkets", "sweep"]);
  }, 60_000);
});

describe("I2: the spare alone", () => {
  test("works off a matured withdrawal request after its delay, so that the next day can be listed", async () => {
    const c = new StubChain();
    c.now = 310;
    c.queue.tail = 1;
    const k = await boot(c, { ACTION_DELAY_SECONDS: "20" });
    for (; c.now <= 700; c.now += 10) await k.keeper.tick();
    // The request is there from the start; the primary would have worked it off at once.
    const at = (call: string) => c.sent.find((x) => x.call === call)?.at ?? 0;
    expect(at("processQueue")).toBe(330);
    expect(at("listDay")).toBeGreaterThan(at("processQueue"));
    expect(k.calls().toSorted()).toEqual([
      "listDay",
      "processQueue",
      "settleClose",
      "settleMarkets",
      "sweep",
    ]);
  }, 30_000);
});

describe("I3: states that must page somebody", () => {
  test("no RPC answers for five minutes: critical, on the wall clock", async () => {
    const c = new StubChain();
    c.chainId = 46630;
    c.now = 300;
    const k = await boot(c, { RPC_URL_SECONDARY: c.secondaryUrl }, { now: wallOf(c) });
    await k.keeper.tick();
    c.down.add("primary");
    c.down.add("secondary");
    c.now += 299;
    await k.keeper.tick().catch(() => {});
    expect(k.keys()).not.toContain("keeperStalled");
    c.now += 2;
    await k.keeper.tick().catch(() => {});
    expect(k.critical()).toContain("keeperStalled");
    c.down.clear();
    await k.keeper.tick();
    const over = k.lines.filter((l) => l.msg === "alert resolved").map((l) => l.alert);
    expect(over).toContain("keeperStalled");
  }, 60_000);

  test("the watchdog says so even when a tick never comes back", async () => {
    const c = new StubChain();
    c.chainId = 46630;
    c.now = -600;
    const k = await boot(c, {}, { now: wallOf(c) });
    await k.keeper.tick();
    k.keeper.watch();
    expect(k.keys()).toEqual([]);
    c.now += 301;
    k.keeper.watch();
    expect(k.critical()).toEqual(["keeperStalled"]);
  }, 30_000);

  test("a wallet that cannot pay is critical, once and not for each token", async () => {
    const c = new StubChain([T1, addr(0xa2)]);
    c.now = 600;
    const k = await boot(c);
    c.fail.eth_sendRawTransaction = { code: -32000, message: "insufficient funds for gas" };
    await k.keeper.tick();
    expect(k.critical().filter((x) => x.startsWith("balance"))).toEqual(["balance:empty"]);
    expect(k.keys().filter((x) => x.startsWith("action:"))).toEqual([]);
    // Over once a transaction has gone out, not before.
    const over = () =>
      k.lines.filter((l) => l.msg === "alert resolved" && l.alert === "balance:empty").length;
    expect(over()).toBe(0);
    c.fail = {};
    c.now += 120;
    await k.keeper.tick();
    expect(k.calls()).toContain("settleClose");
    expect(over()).toBe(1);
  }, 30_000);
});

describe("I4: gas is kept back for settling", () => {
  test("below the reserve only settle, distribute, sweep and list are sent, and an alert is critical", async () => {
    const c = new StubChain();
    c.now = -7_000;
    // The stub's wallet holds 1 ETH: less than half the reserve, which the queue may still use (N4 of the second look).
    const k = await boot(c, { MIN_BALANCE_WEI: (3n * 10n ** 18n).toString() });
    while (k.keeper.memory().markets === 0) await k.keeper.tick();
    for (let i = 0; i < 250; i++) c.trade(addr(0xbb00 + i));
    c.queue.tail = 400;
    for (c.now = 310; c.now <= 1_200; c.now += 60) await k.keeper.tick();
    // The factory refuses a listing while matured requests wait, so that waits too: hence the critical alert.
    expect(k.calls()).toEqual(["settleClose", "settleMarkets", "sweep"]);
    expect(k.critical()).toContain("balance");
    c.queue.head = 400; // somebody else worked them off
    await k.keeper.tick();
    expect(k.calls()).toEqual(["settleClose", "settleMarkets", "sweep", "listDay"]);
  }, 60_000);

  test("the queue is worked off down to half the reserve, in smaller batches at the end, and never below it", async () => {
    const floor = 10n ** 18n;
    const c = new StubChain();
    c.baseFee = 20_000_000n; // 0.02 gwei
    c.now = 600;
    const k = await boot(c, { MIN_BALANCE_WEI: (2n * floor).toString() });
    while (c.day().live) await k.keeper.tick();
    c.queue.tail = 10_000;
    // Gas money for a full batch at the most that is offered, and for part of a second one. The stub takes all of it.
    const offered = 2n * c.baseFee;
    c.balance = floor + 12_000_000n * offered;
    c.batchTakesItsLimit = true;
    const seen: number[] = [];
    for (let i = 0; i < 12; i++) {
      const before = c.queue.head;
      await k.keeper.tick();
      if (c.queue.head > before) seen.push(c.queue.head - before);
      expect(c.balance).toBeGreaterThanOrEqual(floor);
    }
    expect(k.count("processQueue")).toBeGreaterThan(1);
    // What is left would not pay for one more request.
    expect(c.balance - floor).toBeLessThan(
      ((30_000n + BigInt(QUEUE_ITEM_GAS)) * 12n * offered) / 10n,
    );
    // And settling is not touched by any of it.
    expect(k.critical()).toContain("balance");
  }, 60_000);

  test("claims come after settling, sweeping and listing, and stop before the reserve, not after it", async () => {
    const reserve = 10n ** 18n;
    const c = new StubChain([T1, addr(0xa2)]);
    c.baseFee = 20_000_000n; // 0.02 gwei
    // A claim's limit in the stub: 0x30000 gas and a fifth more, at twice the base fee.
    const most = ((0x30000n * 12n) / 10n) * 2n * c.baseFee;
    c.now = -7_000;
    // One transaction for each account, and gas money for two of them and a bit.
    const env = {
      MIN_BALANCE_WEI: String(reserve),
      CLAIM_CHUNK: "1",
      BOUNTY_CLAIM_MIN: "1000000000",
    };
    const k = await boot(c, env);
    while ((k.keeper.memory().markets ?? 0) < 2) await k.keeper.tick();
    for (let i = 0; i < 9; i++) c.trade(addr(0xbb00 + i));
    c.balance = reserve + 3n * most - 1n;
    c.costOfClaims = most;
    for (c.now = 310; c.now <= 1_200; c.now += 60) {
      await k.keeper.tick();
      expect(c.balance).toBeGreaterThanOrEqual(reserve);
    }
    const calls = k.calls();
    expect(k.count("claimMany")).toBe(2);
    const last = (name: string) => calls.lastIndexOf(name);
    for (const essential of ["settleClose", "settleMarkets", "sweep", "listDay"]) {
      expect(k.count(essential)).toBe(2);
      expect(last(essential)).toBeLessThan(calls.indexOf("claimMany"));
    }
    // The wallet is still above the reserve, and yet somebody is told that the others wait. Once, not in every tick.
    expect(c.balance).toBeGreaterThan(reserve);
    expect(k.critical().filter((x) => x === "balance")).toEqual(["balance"]);
    c.balance = 2n * reserve;
    await k.keeper.tick();
    expect(k.count("claimMany")).toBe(9);
    await k.keeper.tick();
    expect(k.lines.some((l) => l.msg === "alert resolved" && l.alert === "balance")).toBe(true);
  }, 60_000);

  test("a thousand dust claims cost nothing, and the day is finished without them", async () => {
    const c = new StubChain();
    c.now = -7_000;
    const k = await boot(c);
    while (k.keeper.memory().markets === 0) await k.keeper.tick();
    c.claim = 3n;
    for (let i = 0; i < 1_100; i++) c.trade(addr(0xcc_0000 + i));
    c.claim = 100_000n; // exactly CLAIM_MIN
    c.trade(addr(0xbb));
    for (c.now = 310; c.now <= 900; c.now += 60) await k.keeper.tick();
    expect(k.count("claimMany")).toBe(1);
    expect(c.day().claimable.size).toBe(1_100);
    const named = k.lines.filter((l) => /below CLAIM_MIN/.test(String(l.msg)));
    expect(named.reduce((n, l) => n + Number(l.claims), 0)).toBe(1_100);
    expect(k.critical()).toEqual([]);
  }, 60_000);

  test("a balance that cannot be read stops a payment, not the listing after it", async () => {
    const c = new StubChain();
    c.now = 600;
    const k = await boot(c);
    while (c.day().live) await k.keeper.tick();
    c.queue.tail = 1;
    c.now += 9_000; // the listing no longer waits for the queue
    // The snapshot reads the balance; the question before a payment comes after it and is not answered.
    c.failBalanceAfter = 1;
    await k.keeper.tick();
    expect(k.calls()).toContain("listDay");
    expect(k.calls()).not.toContain("processQueue");
    c.failBalanceAfter = Number.POSITIVE_INFINITY;
    await k.keeper.tick();
    expect(k.calls()).toContain("processQueue");
  }, 30_000);

  test("the default on chain 8453 is a day of five stocks at MAX_FEE_GWEI", async () => {
    for (const [gwei, reserve] of [
      ["1", 5n * 10n ** 16n],
      ["3", 15n * 10n ** 16n],
    ] as const) {
      const c = new StubChain([liveView(0, T1)]);
      c.chainId = 8453;
      c.now = -600;
      c.balance = reserve - 1n;
      const env = { RPC_URL_SECONDARY: c.secondaryUrl, START_BLOCK: "1", MAX_FEE_GWEI: gwei };
      const k = await boot(c, env, { now: wallOf(c) });
      await k.keeper.tick();
      expect(k.keys()).toEqual(["balance"]);
      c.balance = reserve;
      await k.keeper.tick();
      expect(k.lines.at(-1)).toMatchObject({ msg: "alert resolved", alert: "balance" });
    }
  }, 30_000);
});

describe("I5: a node that refuses a gap in the nonces", () => {
  test("after a dropped block the keeper goes back to the free nonce by itself", async () => {
    const c = new StubChain();
    c.refusesGaps = true;
    c.now = 310;
    const k = await boot(c);
    await k.keeper.tick();
    c.dropLast();
    c.day().close = { final_: false, roundId: 0n, price8: 0n, dayVoid: 0 };
    for (let i = 0; i < 4; i++) {
      c.now += 60;
      await k.keeper.tick();
    }
    expect(c.day().close.final_).toBe(true);
    expect(c.mined[0]?.nonce).toBe(0);
  }, 30_000);
});

describe("third look, P2: a healthy evening pages nobody", () => {
  const lost = (k: Awaited<ReturnType<typeof boot>>) =>
    k.keys().filter((x) => x.startsWith("marketNotSwept"));
  /** The day is settled and swept, the next one listed, and somebody trades in it. */
  async function evening(env: Record<string, string> = {}, tokens = [T1]) {
    const c = new StubChain(tokens);
    c.now = 310;
    const k = await boot(c, env);
    for (; c.now < 700; c.now += 60) await k.keeper.tick();
    expect(k.calls()).toContain("listDay");
    c.trade(addr(0xbb01), c.day(T1, D + 2));
    return { c, k };
  }
  const night = async (c: StubChain, k: Awaited<ReturnType<typeof boot>>, until: number) => {
    for (; c.now < until; c.now += 600) await k.keeper.tick();
  };

  test("trades in the next day's markets, through the whole night", async () => {
    const { c, k } = await evening();
    await night(c, k, 60_000);
    expect(lost(k)).toEqual([]);
  }, 60_000);

  test("a market that is really lost still alerts beside them", async () => {
    const { c, k } = await evening();
    c.ghosts = 1;
    await night(c, k, 6_000);
    expect(lost(k)).toContain("marketNotSwept");
    c.ghosts = 0;
    await k.keeper.tick();
    expect(k.lines.some((l) => l.msg === "alert resolved" && l.alert === "marketNotSwept")).toBe(
      true,
    );
  }, 60_000);

  test("a day of a stock that TOKENS leaves out, listed by somebody else, is no fault either", async () => {
    const other = addr(0xa2);
    const c = new StubChain([T1, other]);
    c.now = -7_000;
    const k = await boot(c, { TOKENS: T1 });
    while (k.keeper.memory().markets === 0) await k.keeper.tick();
    c.trade(addr(0xbb02), c.day(other));
    // Until its settle window ends it can be settled in time by whoever listed it.
    await night(c, k, 7_200);
    expect(lost(k)).toEqual([]);
  }, 60_000);
});

describe("the minor findings", () => {
  test("M1: the offer of an empty transfer stops near the market too", async () => {
    const c = new StubChain();
    c.now = 600;
    c.automine = false;
    c.baseFee = GWEI;
    const k = await boot(c, { TX_TIMEOUT_SECONDS: "3600" }, { tickBudgetMs: 50 });
    const real = Date.now;
    let ahead = 0;
    Date.now = () => real() + ahead;
    try {
      await k.keeper.tick();
      c.apply("settleClose");
      for (let i = 0; i < 40; i++) {
        ahead += 3_600_000;
        await k.keeper.tick();
      }
    } finally {
      Date.now = real;
    }
    expect(c.mempool[0]?.call).toBe("nothing");
    expect(c.mempool[0]?.maxFee).toBeLessThan(10n * GWEI);
  }, 30_000);

  test("M2: the heads are compared in seconds, and only a gap that lasts is reported", async () => {
    const c = new StubChain();
    c.now = -600;
    let behind = 0;
    const k = await boot(c, { RPC_URL_SECONDARY: front(c, { now: () => c.now - behind }) });
    const tick = async (seconds: number, n = 1) => {
      behind = seconds;
      for (let i = 0; i < n; i++) await k.keeper.tick();
    };
    // One block a second here: 25 blocks once, or 9 seconds for long, are nothing.
    await tick(25);
    await tick(9, 5);
    await tick(25, 2);
    expect(k.keys()).toEqual([]);
    await tick(25);
    expect(k.keys()).toEqual(["rpcHead"]);
  }, 30_000);

  test("M3: MAX_FEE_GWEI=0 is refused", () => {
    const env = { RPC_URL: "http://a.invalid", KEEPER_PRIVATE_KEY: `0x${"11".repeat(32)}` };
    const load = (v: string) => loadConfig({ ...env, FACTORY_ADDRESS: FACTORY, MAX_FEE_GWEI: v });
    expect(() => load("0")).toThrow(ConfigError);
    expect(() => load("0")).toThrow("MAX_FEE_GWEI must be at least 1");
    expect(load("1").maxFeeGwei).toBe(1n);
  });

  test("an early close that is not listed is one info line a day, and no alert", async () => {
    const c = new StubChain();
    c.now = 600;
    const k = await boot(c, { LIST_EARLY_CLOSE: "false" });
    for (let i = 0; i < 6; i++) {
      await k.keeper.tick();
      c.now += 60;
    }
    const said = k.lines.filter((l) => String(l.msg).includes("early close"));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatchObject({ level: "info", dayId: D + 2 });
    expect(k.keys().filter((x) => x.includes(`${T}:${D + 2}`))).toEqual([]);
    c.now += 86_400;
    await k.keeper.tick();
    expect(k.lines.filter((l) => String(l.msg).includes("early close"))).toHaveLength(2);
  }, 30_000);
});
