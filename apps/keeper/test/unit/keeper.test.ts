import { afterAll, describe, expect, test } from "bun:test";
import { settlement } from "@closari/core";
import { createAlerts, jsonLogger } from "@closari/service";
import { getAddress } from "viem";
import { ConfigError, loadConfig } from "../../src/config.ts";
import { createKeeper, type KeeperOptions } from "../../src/keeper.ts";
import { MockRounds } from "../../src/mock-rounds.ts";
import { D, T1 } from "./fixtures.ts";
import { FACTORY, StubChain } from "./stub-chain.ts";

const END = settlement.SETTLE_WINDOW;
const chains: StubChain[] = [];
afterAll(() => {
  for (const c of chains) c.stop();
});

/** The real keeper on a stub chain, every line it logs and every body it posts to the webhook. */
async function start(
  env: Record<string, string> = {},
  opts: KeeperOptions = {},
  chainId = 31337,
  webhook = async () => new Response(),
) {
  const chain = new StubChain();
  chain.chainId = chainId;
  chains.push(chain);
  const lines: string[] = [];
  const log = jsonLogger((l) => lines.push(l), "debug");
  const posts: string[] = [];
  const post = async (_: unknown, init?: RequestInit) => {
    posts.push(String(init?.body));
    return webhook();
  };
  const alerts = createAlerts({
    log,
    webhooks: { critical: "http://webhook.invalid", warn: "http://webhook.invalid" },
    fetch: post as typeof fetch,
    clock: () => chain.now,
  });
  const keeper = await createKeeper(
    loadConfig({
      RPC_URL: chain.url,
      KEEPER_PRIVATE_KEY: `0x${"11".repeat(32)}`,
      FACTORY_ADDRESS: FACTORY,
      ...env,
    }),
    { log, alerts, ...opts },
  );
  /** Ticks every 30 s from `from` up to `to` (seconds after the bell); the next run goes on where this one ended. */
  const run = async (from: number, to: number) => {
    for (chain.now = from; chain.now <= to; chain.now += 30) await keeper.tick();
  };
  return { chain, keeper, alerts, lines, posts, run };
}

/** How an alert key names the stub's token and day. */
const DAY = `${getAddress(T1)}:${D}`;

describe("the keeper's loop", () => {
  // The waits reach their cap within minutes, so starting late in the window shows the same schedule. The start times
  // are chosen so that a keeper that only caps its waits, without looking at the end of the window, tries at
  // bell + 7,090 s and has no try left after that.
  test.each([
    ["Internal error", -32603, 6_040, [`action:settleClose:stuck:${DAY}`]],
    ["insufficient funds for gas", -32000, 6_070, ["balance:empty"]],
  ])(
    "reads work but sending fails (%s) until a minute before the window closes: the day still settles",
    async (message, code, from, alerted) => {
      const k = await start();
      k.chain.fail.eth_sendRawTransaction = { code, message };
      await k.run(from, END - 61);
      expect(k.chain.sent).toEqual([]);
      expect(k.chain.refused.at(-1)).toEqual({ at: 7_090, call: "settleClose" });
      k.chain.fail.eth_sendRawTransaction = undefined;
      await k.run(k.chain.now, END);
      expect(k.chain.sent[0]).toEqual({ at: 7_150, call: "settleClose" });
      // An empty wallet alerts at once, a node failure after five tries.
      const keys = k.alerts.sent.map((a) => a.key);
      expect(keys.filter((x) => /^(action|balance):/.test(x))).toEqual(alerted);
      expect(keys.some((x) => x.startsWith("noDayFinal:"))).toBe(true);
    },
    30_000,
  );

  test("a webhook that never answers delays no transaction: the same day settles at the same second", async () => {
    const day = async (webhook?: () => Promise<Response>) => {
      const k = await start({}, {}, 31337, webhook);
      k.chain.fail.eth_sendRawTransaction = { code: -32603, message: "Internal error" };
      await k.run(6_040, END - 61);
      k.chain.fail.eth_sendRawTransaction = undefined;
      await k.run(k.chain.now, END);
      return { sent: k.chain.sent, tried: k.chain.refused, alerts: k.posts.length };
    };
    const dead = await day(() => new Promise<Response>(() => {}));
    expect(dead.alerts).toBeGreaterThan(1);
    expect(dead.sent[0]).toEqual({ at: 7_150, call: "settleClose" });
    expect(dead).toEqual(await day());
  }, 30_000);

  test("a hot spare serves its delay once: after that it tries as often, and as late, as the primary", async () => {
    const triesOf = async (env: Record<string, string>, from: number) => {
      const k = await start(env);
      k.chain.fail.eth_sendRawTransaction = { code: -32603, message: "Internal error" };
      await k.run(from, END);
      return k.chain.refused.map((x) => x.at);
    };
    const primary = await triesOf({}, 6_040);
    expect(primary.length).toBeGreaterThan(10);
    // The spare sees the action 300 s earlier, so both send for the opening time in the same tick.
    expect(await triesOf({ ACTION_DELAY_SECONDS: "300" }, 5_740)).toEqual(primary);
  }, 30_000);
});

describe("a token taken off the allow-list while its day is live", () => {
  /** The keeper's transactions and alerts from `from` to `to`, after an AssetSet with `listed`. The next session
   *  after the fixture's day is an early close, so the listed token lists it only with LIST_EARLY_CLOSE. */
  async function dayOf(o: { listed: boolean; restart?: boolean }, from: number, to: number) {
    const k = await start({ LIST_EARLY_CLOSE: "true" });
    if (!o.restart) await k.run(-3_600, -3_600);
    k.chain.now = -3_570;
    k.chain.setListed(o.listed);
    await k.run(from, to);
    return { calls: k.chain.sent.map((x) => x.call), alerts: k.alerts.sent.map((a) => a.key) };
  }

  test("its day is still settled and swept; only a token on the list gets a new day", async () => {
    const finished = ["settleClose", "settleMarkets", "sweep"];
    expect((await dayOf({ listed: true }, 600, 900)).calls).toEqual([...finished, "listDay"]);
    expect((await dayOf({ listed: false }, 600, 900)).calls).toEqual(finished);
  }, 30_000);

  test("a keeper started after that finds the day too", async () => {
    const { calls } = await dayOf({ listed: false, restart: true }, 600, 900);
    expect(calls).toEqual(["settleClose", "settleMarkets", "sweep"]);
  }, 30_000);

  test("its day is still watched, and expires when the settle window has closed", async () => {
    const { calls, alerts } = await dayOf({ listed: false }, END + 10, END + 300);
    expect(calls).toEqual(["voidExpired", "settleMarkets", "sweep"]);
    const day = `${getAddress(T1)}:${D}`;
    expect(alerts).toEqual([`noDayFinal:${day}`, `dayVoid:${day}`]);
  }, 30_000);
});

describe("the text of a failure, written by the node or the contract", () => {
  test.each([
    ["a revert", "alert", 3, "execution reverted", [`action:settleClose:Error:${DAY}`]],
    ["a node failure", "retry", -32603, "Internal error", []],
  ])(
    "%s: no URL and no long text in the log or the webhook, and one alert however the text changes",
    async (_, status, code, lead, alerted) => {
      const k = await start();
      for (let i = 0; i < 4; i++) {
        const url = "https://rpc.example.invalid/v2/k3yS3cr3tValue";
        const message = `${lead}, request ${i} to ${url} failed: ${"x".repeat(10_000)}`;
        k.chain.fail.eth_estimateGas = { code, message };
        await k.run(600 + i * 150, 600 + i * 150);
      }
      const tries = k.lines.filter((l) => l.includes(`"msg":"settleClose ${status}"`));
      expect(tries).toHaveLength(4);
      expect(tries[3]).toContain(`${lead}, request 3 to <url>`);
      for (const text of [...k.lines, ...k.posts]) {
        expect(text).not.toContain("k3yS3cr3tValue");
        // The node wrote 10,000 of them.
        expect(text).not.toContain("x".repeat(400));
      }
      for (const line of k.lines) expect(line.length).toBeLessThan(1_500);
      // A post has our own words three times, for each kind of chat. The sentence about the day is one for people, without a word
      // of the node's.
      for (const post of k.posts) {
        const { code: what, content } = JSON.parse(post) as { code: string; content: string };
        expect(content.length).toBeLessThan(1_000);
        if (what === "noDayFinal") expect(content).not.toMatch(/xxx|request \d/);
      }
      const keys = k.alerts.sent.map((a) => a.key).filter((x) => x.startsWith("action:"));
      expect(keys).toEqual(alerted);
      expect(k.posts).toHaveLength(k.alerts.sent.length);
    },
    60_000,
  );
});

describe("an action that the node keeps failing", () => {
  const secret = "k3yS3cr3tValue";
  const nodeFails = {
    code: -32603,
    message: `Internal error at https://rpc.example.invalid/v2/${secret}`,
  };

  /** The keeper up to the tick that sent `last`. After it every gas estimate fails, while reads go on working. */
  async function failingAfter(last: string) {
    const k = await start({ LIST_EARLY_CLOSE: "true" });
    k.chain.now = 600;
    const tick = async () => {
      await k.keeper.tick();
      k.chain.now += 30;
    };
    while (!k.chain.sent.some((x) => x.call === last)) await tick();
    k.chain.fail.eth_estimateGas = nodeFails;
    const count = (msg: string) => k.lines.filter((l) => l.includes(`"msg":"${msg}"`)).length;
    return {
      ...k,
      tick,
      /** Ticks until `kind` has failed `n` times. */
      failures: async (kind: string, n: number) => {
        while (count(`${kind} retry`) < n) await tick();
      },
      forSeconds: async (seconds: number) => {
        for (const end = k.chain.now + seconds; k.chain.now < end; ) await tick();
      },
      stuck: () => k.alerts.sent.map((a) => a.key).filter((x) => x.includes(":stuck")),
      resolved: () => k.lines.map((l) => JSON.parse(l)).filter((l) => l.msg === "alert resolved"),
    };
  }
  const cases: [string, string, string, number][] = [
    ["settleClose", "settle", "settleMarkets", D],
    ["sweep", "listDay", "listDay", D + 2],
  ];

  test.each(cases)(
    "after %s was sent, %s fails five times in a row: one alert, resolved when it succeeds",
    async (last, kind, call, dayId) => {
      const k = await failingAfter(last);
      await k.failures(kind, 4);
      expect(k.stuck()).toEqual([]);
      await k.failures(kind, 5);
      const key = `action:${kind}:stuck:${getAddress(T1)}:${dayId}`;
      expect(k.stuck()).toEqual([key]);

      const post = JSON.parse(k.posts.find((x) => x.includes(":stuck")) ?? "{}");
      expect(post).toMatchObject({ action: kind, token: getAddress(T1), dayId, failures: 5 });
      expect(post.errorName).toMatch(/^\w+Error$/);
      expect(JSON.stringify(post)).not.toContain("Internal error");
      expect([...k.lines, ...k.posts].join()).not.toContain(secret);

      // Further failures: nothing more within the hour, then one reminder.
      await k.failures(kind, 9);
      expect(k.stuck()).toHaveLength(1);
      await k.forSeconds(3_600);
      expect(k.stuck()).toHaveLength(2);
      expect(k.resolved()).toEqual([]);

      k.chain.fail.eth_estimateGas = undefined;
      await k.forSeconds(660);
      expect(k.chain.sent.map((x) => x.call)).toContain(call);
      expect(k.resolved()).toHaveLength(1);
      expect(k.resolved()[0]).toMatchObject({ alert: key, action: kind, dayId });
      expect(k.stuck()).toHaveLength(2);
    },
    60_000,
  );

  test("it is resolved too when somebody else does the work", async () => {
    const k = await failingAfter("settleClose");
    await k.failures("settle", 5);
    k.chain.apply("settleMarkets");
    await k.tick();
    expect(k.resolved()).toHaveLength(1);
    expect(k.resolved()[0]).toMatchObject({ alert: `action:settle:stuck:${DAY}` });
  }, 30_000);

  test.each(cases)(
    "after %s was sent, %s fails four times and then succeeds: no alert",
    async (last, kind, call) => {
      const k = await failingAfter(last);
      await k.failures(kind, 4);
      k.chain.fail.eth_estimateGas = undefined;
      await k.forSeconds(1_200);
      expect(k.chain.sent.map((x) => x.call)).toContain(call);
      expect(k.stuck()).toEqual([]);
      expect(k.resolved()).toEqual([]);
    },
    30_000,
  );
});

describe("mock rounds", () => {
  const mock = { MOCK_ROUNDS: "true" };
  const given = { rounds: new MockRounds() };

  test("a keeper with mock rounds refuses to start on any chain but anvil's", async () => {
    for (const refused of [start(mock, {}, 8453), start({}, given, 8453)]) {
      const e = await refused.then(
        () => null,
        (x: unknown) => x,
      );
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as Error).message).toMatch(/MOCK_ROUNDS.*8453/);
    }
  });

  test("it starts on anvil, and without mock rounds it starts on another chain", async () => {
    await start(mock);
    await start({}, given);
    await start({}, {}, 46630);
  });
});
