import { afterEach, describe, expect, test } from "bun:test";
import { createAlerts, jsonLogger } from "@closari/service";
import { getAddress } from "viem";
import { loadConfig } from "../../src/config.ts";
import { createKeeper, type KeeperOptions } from "../../src/keeper.ts";
import { raiseFees, TxInFlight, TxSender } from "../../src/tx.ts";
import { addr, D, T1 } from "./fixtures.ts";
import { FACTORY, QUEUE_ITEM_GAS, StubChain } from "./stub-chain.ts";

const GWEI = 10n ** 9n;
const chains: StubChain[] = [];
afterEach(() => {
  for (const c of chains.splice(0)) c.stop();
});

/** A keeper on a stub chain, five minutes and more after the bell, whose transactions time out after a second. */
async function start(
  env: Record<string, string> = {},
  opts: KeeperOptions = {},
  chain = new StubChain(),
) {
  chains.push(chain);
  chain.now = 600;
  const lines: string[] = [];
  const log = jsonLogger((l) => lines.push(l), "debug");
  const alerts = createAlerts({ log, clock: () => 0 });
  const boot = (more: KeeperOptions = {}) =>
    createKeeper(
      loadConfig({
        RPC_URL: chain.url,
        KEEPER_PRIVATE_KEY: `0x${"11".repeat(32)}`,
        FACTORY_ADDRESS: FACTORY,
        TX_TIMEOUT_SECONDS: "1",
        ...env,
      }),
      { log, alerts, ...opts, ...more },
    );
  const keeper = await boot();
  return {
    chain,
    keeper,
    boot,
    alerts,
    lines,
    keys: () => alerts.sent.map((a) => a.key),
    said: (msg: string) => lines.map((l) => JSON.parse(l)).filter((l) => l.msg === msg),
  };
}
const calls = (c: StubChain) => c.sent.map((x) => x.call);
/** Not one tick may put a second nonce into the mempool. */
const oneNonce = (c: StubChain) =>
  expect(new Set(c.mempool.map((t) => t.nonce)).size).toBeLessThanOrEqual(1);

describe("raiseFees", () => {
  test("raises both fees by at least 12.5%, to the market's when that is more, and never above the cap", () => {
    const old = { max: 100n, tip: 8n };
    const low = { max: 10n, tip: 0n };
    expect(raiseFees(old, low)).toEqual({ max: 113n, tip: 9n });
    expect(raiseFees(old, { max: 500n, tip: 50n })).toEqual({ max: 500n, tip: 50n });
    expect(raiseFees(old, { max: 500n, tip: 50n }, 200n)).toEqual({ max: 200n, tip: 50n });
    expect(raiseFees(old, low, 113n)).toEqual({ max: 113n, tip: 9n });
    // 112 is under the 12.5%: a node could refuse it, so there is no offer to make.
    expect(raiseFees(old, low, 112n)).toBeNull();
    // Small and zero fees still rise, and the tip never passes the maximum.
    expect(raiseFees({ max: 0n, tip: 0n }, { max: 0n, tip: 0n })).toEqual({ max: 1n, tip: 1n });
    expect(raiseFees({ max: 7n, tip: 7n }, { max: 1n, tip: 90n })).toEqual({ max: 8n, tip: 8n });
  });
});

describe("a transaction without a receipt", () => {
  test("ends the tick's sends; it is replaced at its nonce with higher fees, and the day goes on", async () => {
    const k = await start({}, {}, new StubChain([T1, addr(0xa2)]));
    k.chain.baseFee = GWEI;
    k.chain.automine = false;
    const r = await k.keeper.tick();
    // Two closes are due: the second one is not sent behind the first.
    expect(r.planned.map((a) => a.kind)).toEqual(["settleClose", "settleClose"]);
    expect(r.results.map((x) => x.status)).toEqual(["pending"]);
    expect(calls(k.chain)).toEqual(["settleClose"]);
    const [old] = k.chain.mempool;

    // A second later the timeout has passed: the same call again, at the same nonce.
    const waiting = k.keeper.tick();
    await Bun.sleep(300);
    const [next] = k.chain.mempool;
    expect(k.chain.mempool).toHaveLength(1);
    expect(next).toMatchObject({ nonce: old?.nonce, call: "settleClose" });
    expect((next?.maxFee ?? 0n) * 8n).toBeGreaterThanOrEqual((old?.maxFee ?? 0n) * 9n);
    expect(next?.tip).toBeGreaterThan(old?.tip as bigint);
    // Mined: the result is recorded and the same tick goes on with the other token.
    k.chain.automine = true;
    k.chain.mine();
    const done = await waiting;
    expect(done.results.slice(0, 2).map((x) => [x.action.kind, x.status])).toEqual([
      ["settleClose", "sent"],
      ["settleClose", "sent"],
    ]);
    expect(k.chain.day(T1).close.final_).toBe(true);
    expect(k.chain.day(addr(0xa2)).close.final_).toBe(true);
    expect(k.chain.mined.map((t) => t.nonce)).toEqual(k.chain.mined.map((_, i) => i));
    expect(k.keys().filter((x) => x !== "txPending" && !x.startsWith("noDayFinal"))).toEqual([]);
  }, 20_000);

  test("inside its timeout it is only waited for, and mined late it still counts", async () => {
    const k = await start({ TX_TIMEOUT_SECONDS: "60" }, { tickBudgetMs: 300 });
    k.chain.automine = false;
    expect((await k.keeper.tick()).results.map((x) => x.status)).toEqual(["pending"]);
    for (let i = 0; i < 2; i++) expect((await k.keeper.tick()).results).toEqual([]);
    expect(calls(k.chain)).toEqual(["settleClose"]);
    k.chain.automine = true;
    k.chain.mine();
    const r = await k.keeper.tick();
    expect(r.results[0]).toMatchObject({ status: "sent", action: { kind: "settleClose" } });
    expect(r.results[1]).toMatchObject({ status: "sent", action: { kind: "settle" } });
    expect(k.keeper.gasReport().settleClose?.count).toBe(1);
  }, 20_000);

  test("a node that does not show what waits at the sequencer: the refused replacement is offered for more", async () => {
    const k = await start();
    k.chain.baseFee = GWEI;
    k.chain.automine = false;
    k.chain.hidesPending = true;
    await k.keeper.tick();
    const old = k.chain.mempool[0]?.maxFee as bigint;
    for (let i = 0; i < 3; i++) {
      await k.keeper.tick();
      oneNonce(k.chain);
    }
    expect(k.chain.mempool[0]?.maxFee).toBeGreaterThan(old);
  }, 20_000);

  test("when somebody else did the work, the nonce is used up by a transfer of nothing", async () => {
    const k = await start();
    k.chain.automine = false;
    await k.keeper.tick();
    k.chain.apply("settleClose");
    k.chain.automine = true;
    // The replacement is mined at once.
    const r = await k.keeper.tick();
    expect(k.chain.mined.map((t) => [t.nonce, t.call]).slice(0, 2)).toEqual([
      [0, "nothing"],
      [1, "settleMarkets"],
    ]);
    // The close that was never mined has no result.
    expect(r.results.map((x) => x.action.kind)).not.toContain("settleClose");
    expect(k.keys().filter((x) => x.startsWith("reverted"))).toEqual([]);
  }, 20_000);

  test("the older version can still be the one that is mined", async () => {
    const k = await start();
    k.chain.automine = false;
    await k.keeper.tick();
    const [old] = k.chain.mempool;
    await k.keeper.tick();
    expect(k.chain.mempool[0]?.hash).not.toBe(old?.hash as never);
    k.chain.mempool = old ? [old] : [];
    k.chain.automine = true;
    k.chain.mine();
    expect((await k.keeper.tick()).results[0]).toMatchObject({ status: "sent", hash: old?.hash });
  }, 20_000);

  test("fees rise with every replacement until the cap; there the keeper alerts, waits, and sends nothing", async () => {
    // Offers 2 gwei at a base fee of 1 gwei; the cap leaves room for one raise.
    const k = await start({ MAX_FEE_GWEI: "3" });
    k.chain.baseFee = GWEI;
    k.chain.automine = false;
    const fees: bigint[] = [];
    for (let i = 0; i < 6; i++) {
      await k.keeper.tick();
      fees.push(k.chain.mempool[0]?.maxFee ?? 0n);
      oneNonce(k.chain);
      await Bun.sleep(100);
    }
    expect(Math.max(...fees.map(Number))).toBeLessThanOrEqual(3e9);
    expect(fees[1]).toBeGreaterThan(fees[0] as bigint);
    expect(fees.at(-1)).toBe(fees.at(-2) as bigint);
    expect(k.keys()).toContain("txFeeCap");
    // It is mined in the end, and the alert is over.
    k.chain.automine = true;
    k.chain.mine();
    await k.keeper.tick();
    expect(k.said("alert resolved").map((l) => l.alert)).toContain("txFeeCap");
    expect(k.chain.day().close.final_).toBe(true);
  }, 30_000);

  /** The offers of the keeper's latest transaction over `n` ticks, each after its timeout. */
  async function offers(k: Awaited<ReturnType<typeof start>>, n: number) {
    const out: bigint[] = [];
    const real = Date.now;
    let ahead = 0;
    Date.now = () => real() + ahead;
    try {
      for (let i = 0; i < n; i++) {
        await k.keeper.tick();
        out.push(k.chain.mempool[0]?.maxFee ?? 0n);
        ahead += 3_600_000;
      }
    } finally {
      Date.now = real;
    }
    return out;
  }

  test("a chain that stands still for hours does not drive the offer up without end", async () => {
    const k = await start({ TX_TIMEOUT_SECONDS: "3600" }, { tickBudgetMs: 50 });
    k.chain.baseFee = GWEI;
    k.chain.automine = false;
    const fees = await offers(k, 40);
    // The market is 2 gwei: four times that is enough for any block to come.
    expect(fees.at(-1)).toBeGreaterThan(6n * GWEI);
    expect(fees.at(-1)).toBeLessThan(10n * GWEI);
    expect(fees.at(-1)).toBe(fees.at(-5) as bigint);
    oneNonce(k.chain);
  }, 30_000);

  test("a replacement refused for want of money does not raise the next offer", async () => {
    const k = await start({ TX_TIMEOUT_SECONDS: "3600" }, { tickBudgetMs: 50 });
    k.chain.baseFee = GWEI;
    k.chain.automine = false;
    const [old] = await offers(k, 1);
    k.chain.fail.eth_sendRawTransaction = { code: -32000, message: "insufficient funds for gas" };
    const real = Date.now;
    Date.now = () => real() + 3_600_000;
    try {
      for (let i = 0; i < 30; i++) await k.keeper.tick();
      k.chain.fail.eth_sendRawTransaction = undefined;
      await k.keeper.tick();
    } finally {
      Date.now = real;
    }
    expect(k.chain.mempool[0]?.maxFee).toBe(((old as bigint) * 9n) / 8n);
  }, 30_000);

  test("a transaction that no node has any more is priced afresh", async () => {
    const k = await start();
    k.chain.baseFee = 10n * GWEI;
    k.chain.automine = false;
    await k.keeper.tick();
    // The node restarted, and the rush is over.
    k.chain.mempool = [];
    k.chain.baseFee = GWEI;
    k.chain.automine = true;
    await k.keeper.tick();
    expect(k.chain.mined[0]).toMatchObject({ nonce: 0, call: "settleClose", maxFee: 2n * GWEI });
  }, 20_000);

  test("a block with a transaction of the keeper is dropped: it goes back to the nonce that is free", async () => {
    const k = await start();
    await k.keeper.tick();
    expect(k.chain.mined).toHaveLength(1);
    k.chain.dropLast();
    // The next transaction has a nonce that cannot be mined now; after the timeout the keeper sees why.
    for (let i = 0; i < 6 && k.chain.mined.length < 3; i++) await k.keeper.tick();
    expect(k.chain.mined.slice(0, 2).map((t) => t.nonce)).toEqual([0, 1]);
  }, 30_000);

  test("a cap below the next base fee: nothing is sent that would be stuck from the start", async () => {
    const k = await start({ MAX_FEE_GWEI: "1" });
    k.chain.baseFee = GWEI;
    const r = await k.keeper.tick();
    expect(r.results[0]).toMatchObject({ status: "retry", errorName: "FeeCapError" });
    expect(calls(k.chain)).toEqual([]);
    expect(k.keys()).toContain("txFeeCap");
  }, 20_000);

  test("after 60 s it alerts, whatever its timeout; the alert ends when the nonce is used", async () => {
    const real = Date.now;
    const k = await start({ TX_TIMEOUT_SECONDS: "3600" }, { tickBudgetMs: 200 });
    try {
      k.chain.automine = false;
      await k.keeper.tick();
      expect(k.keys()).not.toContain("txPending");
      Date.now = () => real() + 61_000;
      await k.keeper.tick();
      expect(k.keys()).toContain("txPending");
      k.chain.automine = true;
      k.chain.mine();
      await k.keeper.tick();
      expect(k.said("alert resolved").map((l) => l.alert)).toContain("txPending");
    } finally {
      Date.now = real;
    }
  }, 20_000);
});

describe("a nonce that this process did not use", () => {
  test("found at start-up, it is left alone for the timeout and then cleared; the closes follow", async () => {
    const k = await start();
    k.chain.baseFee = GWEI;
    k.chain.occupyNonce(5n * GWEI);
    k.chain.automine = false;
    await k.keeper.tick();
    expect(calls(k.chain)).toEqual([]);
    // The offer starts at the market and rises until the node takes it for the unknown one, whose fee is higher.
    k.chain.automine = true;
    await Bun.sleep(1_000);
    for (let i = 0; i < 20 && !k.chain.day().close.final_; i++) {
      await k.keeper.tick();
      oneNonce(k.chain);
    }
    expect(k.chain.mined[0]).toMatchObject({ nonce: 0, call: "nothing" });
    expect(k.chain.mined[1]).toMatchObject({ nonce: 1, call: "settleClose" });
  }, 30_000);

  test("a restart with a transaction in flight: the new keeper does not queue behind it", async () => {
    const k = await start();
    k.chain.automine = false;
    await k.keeper.tick();
    const again = await k.boot();
    expect((await again.tick()).results).toEqual([]);
    expect(calls(k.chain)).toEqual(["settleClose"]);
    // The old one is mined after all: nothing to clear.
    k.chain.automine = true;
    k.chain.mine();
    const r = await again.tick();
    expect(r.results.map((x) => x.action.kind)[0]).toBe("settle");
    expect(k.chain.mined.map((t) => t.nonce)).toEqual(k.chain.mined.map((_, i) => i));
  }, 20_000);
});

describe("a send whose answer is lost", () => {
  test("viem's own retry finds the node has it: one transaction, one result", async () => {
    const k = await start();
    k.chain.loseAnswers = 1;
    expect((await k.keeper.tick()).results[0]).toMatchObject({
      status: "sent",
      action: { kind: "settleClose" },
    });
    expect(calls(k.chain).filter((c) => c === "settleClose")).toHaveLength(1);
  }, 20_000);

  test("when no answer comes at all, the next tick sends the same bytes again, long before the timeout", async () => {
    const k = await start({ TX_TIMEOUT_SECONDS: "3600" }, { tickBudgetMs: 500 });
    k.chain.automine = false;
    k.chain.loseAnswers = 10;
    expect((await k.keeper.tick()).results[0]?.status).toBe("pending");
    const [tx] = k.chain.mempool;
    k.chain.mempool = []; // the node lost it
    k.chain.loseAnswers = 0;
    k.chain.automine = true;
    const r = await k.keeper.tick();
    expect(r.results[0]).toMatchObject({ status: "sent", hash: tx?.hash });
    expect(k.chain.mined[0]?.hash).toBe(tx?.hash as never);
  }, 30_000);

  test("a refused send leaves no nonce behind", async () => {
    const k = await start();
    k.chain.fail.eth_sendRawTransaction = { code: -32000, message: "insufficient funds for gas" };
    expect((await k.keeper.tick()).results[0]?.status).toBe("alert");
    k.chain.fail.eth_sendRawTransaction = undefined;
    k.chain.now += 90;
    await k.keeper.tick();
    expect(k.chain.mined[0]).toMatchObject({ nonce: 0, call: "settleClose" });
    // An empty wallet is one alert, not one for each token.
    expect(k.keys()).toContain("balance:empty");
  }, 20_000);
});

describe("the tick is bounded", () => {
  const tokens = Array.from({ length: 6 }, (_, i) => addr(0xa1 + i));

  test("tokens whose sends are slow to fail do not keep the others out, however many ticks it takes", async () => {
    const k = await start({}, { tickBudgetMs: 150 }, new StubChain(tokens));
    k.chain.fail.eth_sendRawTransaction = { code: -32603, message: "Internal error" };
    // Every contract read takes a while, so a tick has time for a few closes only.
    k.chain.readMs = 15;
    const tried = new Set<string>();
    const most: number[] = [];
    for (let i = 0; i < 12 && tried.size < tokens.length; i++) {
      const t0 = performance.now();
      const r = await k.keeper.tick();
      most.push(performance.now() - t0);
      for (const x of r.results) if ("token" in x.action) tried.add(x.action.token);
      expect(r.results.length).toBeLessThan(tokens.length);
      k.chain.now += 30;
    }
    expect([...tried].sort()).toEqual(tokens.map((t) => getAddress(t)).sort());
    expect(k.said("the tick ends before its plan does").length).toBeGreaterThan(0);
  }, 30_000);

  test("two tokens stuck in the same action are two alerts, each with its name", async () => {
    const two = tokens.slice(0, 2);
    const k = await start({}, {}, new StubChain(two));
    k.chain.fail.eth_estimateGas = { code: -32603, message: "Internal error" };
    for (let i = 0; i < 14; i++) {
      await k.keeper.tick();
      k.chain.now += 60;
    }
    expect(k.keys().filter((x) => x.includes(":stuck"))).toEqual(
      two.map((t) => `action:settleClose:stuck:${getAddress(t)}:${D}`),
    );
  }, 30_000);
});

describe("a long withdrawal queue", () => {
  test("goes in batches that fit the gas of one transaction, one after the other in the same tick", async () => {
    const k = await start();
    while ((await k.keeper.tick()).results.length); // the day is settled and swept
    k.chain.queue.tail = 1_000;
    const r = await k.keeper.tick();
    const batches = r.results.filter((x) => x.action.kind === "processQueue");
    expect(batches.reduce((n, x) => n + (x.processed ?? 0), 0)).toBe(1_000);
    expect(k.chain.queue.head).toBe(1_000);
    // The limit is the estimate with a fifth on top, and at most 8 M gas.
    expect(batches.length).toBeLessThanOrEqual(14);
    for (const b of batches) expect((b.processed ?? 0) * QUEUE_ITEM_GAS).toBeLessThan(8_000_000);
    expect((await k.keeper.tick()).results).toEqual([]);
  }, 30_000);

  test("stops when the tick's time is up and goes on in the next one", async () => {
    const k = await start();
    await k.keeper.tick();
    k.chain.queue.tail = 100_000;
    // The same account from here on, with less time for a tick.
    const short = await k.boot({ tickBudgetMs: 400 });
    const before = performance.now();
    await short.tick();
    expect(performance.now() - before).toBeLessThan(3_000);
    const after = k.chain.queue.head;
    expect(after).toBeGreaterThan(0);
    expect(after).toBeLessThan(100_000);
    await short.tick();
    expect(k.chain.queue.head).toBeGreaterThan(after);
  }, 30_000);
});

test("the sender itself refuses a second transaction while one is in flight", async () => {
  const sender = new TxSender({
    clients: { client: {}, account: {}, chainId: 1 } as never,
    log: () => {},
    alerts: createAlerts({ log: () => {} }),
    cfg: { txTimeoutSeconds: 1 },
  });
  Object.assign(sender, { pending: { nonce: 0 } });
  await expect(sender.send({} as never, null, 0)).rejects.toBeInstanceOf(TxInFlight);
});
