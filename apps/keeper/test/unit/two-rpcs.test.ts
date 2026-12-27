// The choice between two RPCs: the cases of the second look at the keeper (N1 to N4), on the real loop.
import { afterEach, describe, expect, test } from "bun:test";
import { createAlerts, jsonLogger } from "@closari/service";
import { liveView } from "@closari/service/testing";
import { loadConfig } from "../../src/config.ts";
import { createKeeper, type KeeperOptions } from "../../src/keeper.ts";
import { addr, CLOSE, T1 } from "./fixtures.ts";
import { FACTORY, StubChain } from "./stub-chain.ts";

type Rpc = { id: number; method: string; params: unknown[] };
const stops: (() => void)[] = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
});

const TOKEN = {
  code: -32602,
  message: "Archive requests require a personal token. Get one at: https://rpc.example/token",
};
/** An RPC in front of the stub: its own delay, its own idea of the time, its own answer to some requests. */
function front(
  chain: StubChain,
  o: {
    ms?: () => number;
    now?: () => number | undefined;
    /** As Base's largest free RPC: for a transaction that it does not know it asks for a token, with HTTP 403 when that is all
     *  that it was asked. */
    asksForToken?: boolean;
    /** So many requests a second, each one in a batch counted, as Base's own node. */
    perSecond?: number;
    /** It answers nothing but HTTP 503. */
    down?: () => boolean;
    say?: (r: Rpc) => { result?: unknown; error?: { code: number; message: string } } | undefined;
  },
) {
  let window = { second: 0, n: 0 };
  const full = () => {
    const second = Math.floor(Date.now() / 1_000);
    if (second !== window.second) window = { second, n: 0 };
    return o.perSecond !== undefined && ++window.n > o.perSecond;
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    fetch: async (req) => {
      const body = (await req.json()) as Rpc | Rpc[];
      if (o.down?.()) return new Response("down", { status: 503 });
      const ms = o.ms?.() ?? 0;
      if (ms) await Bun.sleep(ms);
      const one = (r: Rpc) => {
        if (full())
          return {
            jsonrpc: "2.0",
            id: r.id,
            error: { code: -32007, message: "25/second request limit reached" },
          };
        const own = o.say?.(r);
        const is = (own ? { jsonrpc: "2.0", id: r.id, ...own } : chain.answer(r, o.now?.())) as {
          result?: unknown;
          error?: unknown;
        };
        return o.asksForToken &&
          /^eth_getTransaction(ByHash|Receipt)$/.test(r.method) &&
          is.result === null
          ? { jsonrpc: "2.0", id: r.id, error: TOKEN }
          : is;
      };
      const all = [body].flat().map(one);
      const status = all.every((x) => (x as { error?: unknown }).error === TOKEN) ? 403 : 200;
      return Response.json(Array.isArray(body) ? all : all[0], { status });
    },
  });
  stops.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}`;
}

/** A keeper on a chain that keeps the time, with a head timeout of 100 ms instead of 3 s. */
async function boot(
  chain: StubChain,
  env: Record<string, string>,
  opts: KeeperOptions = {},
  chainId = 46630,
) {
  chain.chainId = chainId;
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
    { log, alerts, now: () => (CLOSE + chain.now) * 1_000, headTimeoutMs: 100, ...opts },
  );
  return {
    keeper,
    lines,
    keys: () => alerts.sent.map((a) => a.key),
    calls: () => chain.sent.map((x) => x.call),
  };
}

describe("N1: a silent RPC is passed over only for one that is current", () => {
  test("a slow primary beside a second RPC that stands still settles the day", async () => {
    const c = new StubChain();
    c.now = -600;
    let ms = 0;
    let frozen: number | undefined;
    const k = await boot(c, {
      RPC_URL: front(c, { ms: () => ms }),
      RPC_URL_SECONDARY: front(c, { now: () => frozen }),
    });
    await k.keeper.tick();
    ms = 130;
    frozen = -100;
    for (const at of [400, 460, 520]) {
      c.now = at;
      await k.keeper.tick();
    }
    expect(k.calls()).toEqual(["settleClose", "settleMarkets", "sweep"]);
    expect(k.keys()).not.toContain("headStale");
  }, 60_000);

  test("a slow second RPC beside a primary that stands still settles it too", async () => {
    const c = new StubChain();
    c.now = -600;
    let ms = 0;
    let frozen: number | undefined;
    const k = await boot(c, {
      RPC_URL: front(c, { now: () => frozen }),
      RPC_URL_SECONDARY: front(c, { ms: () => ms }),
    });
    await k.keeper.tick();
    ms = 130;
    frozen = -100;
    c.now = 400;
    await k.keeper.tick();
    expect(k.calls()).toEqual(["settleClose"]);
  }, 60_000);

  test("single slow answers of a healthy primary post nothing", async () => {
    const c = new StubChain();
    c.now = -7_000;
    let ms = 0;
    const k = await boot(c, {
      RPC_URL: front(c, { ms: () => ms }),
      RPC_URL_SECONDARY: front(c, { now: () => -7_000 }),
    });
    for (let i = 0; i < 6; i++) {
      ms = i % 2 ? 130 : 0;
      await k.keeper.tick();
      c.now += 60;
    }
    expect(k.keys().filter((x) => x !== "rpcHead")).toEqual([]);
  }, 60_000);

  test("a primary that is gone beside one that stands still: said at once, and nothing is done on the old view", async () => {
    const c = new StubChain();
    c.now = -600;
    const k = await boot(c, { RPC_URL_SECONDARY: front(c, { now: () => -600 }) });
    await k.keeper.tick();
    c.now = 600;
    c.down.add("primary");
    await expect(k.keeper.tick()).rejects.toThrow();
    expect(k.keys()).toContain("headStale");
    expect(c.sent).toEqual([]);
    c.down.clear();
    await k.keeper.tick();
    expect(k.calls()).toEqual(["settleClose"]);
  }, 30_000);
});

test("while all is well the second RPC is asked once a minute, and at once when the primary falls behind", async () => {
  const c = new StubChain();
  c.now = -7_000;
  let asked = 0;
  let behind = 0;
  const k = await boot(c, {
    RPC_URL: front(c, { now: () => c.now - behind }),
    RPC_URL_SECONDARY: front(c, {
      say: () => {
        asked++;
        return undefined;
      },
    }),
  });
  asked = 0;
  for (let i = 0; i < 12; i++) {
    await k.keeper.tick();
    c.now += 5;
  }
  // The chain id and the newest block, in one tick of twelve.
  expect(asked).toBe(2);
  await k.keeper.tick();
  expect(asked).toBe(4);
  behind = 40;
  c.now += 5;
  await k.keeper.tick();
  expect(asked).toBeGreaterThan(6);
  expect(k.keys()).toEqual([]);
}, 60_000);

describe("N2: what a node refuses is heard while the other one is passed over", () => {
  const seconds = ["down", "40 s behind"] as const;
  const second = (c: StubChain, which: (typeof seconds)[number], from: () => boolean) =>
    front(c, {
      now: () => (which === "40 s behind" && from() ? c.now - 40 : undefined),
      say: () =>
        which === "down" && from() ? { error: { code: -32603, message: "starting" } } : undefined,
    });

  test.each([...seconds])(
    "second RPC %s: a refused log page shrinks, and the token is found",
    async (which) => {
      const c = new StubChain();
      c.now = 600;
      let on = false;
      const k = await boot(
        c,
        {
          RPC_URL: front(c, {
            say: ({ method, params }) => {
              const q = params?.[0] as { fromBlock: string; toBlock: string };
              return method === "eth_getLogs" && Number(q.toBlock) - Number(q.fromBlock) > 2_000
                ? { error: { code: -32005, message: "query exceeds max block range" } }
                : undefined;
            },
          }),
          RPC_URL_SECONDARY: second(c, which, () => on),
        },
        { syncWaitMs: 2_500 },
      );
      on = true;
      if (which === "down") c.down.add("secondary");
      for (let i = 0; i < 8 && !c.day().close.final_; i++) {
        await k.keeper.tick().catch(() => {});
        c.now += 30;
      }
      expect(c.day().close.final_).toBe(true);
    },
    60_000,
  );

  test.each([...seconds])(
    "second RPC %s: an empty wallet is named",
    async (which) => {
      const c = new StubChain();
      c.now = 600;
      let on = false;
      const k = await boot(c, { RPC_URL_SECONDARY: second(c, which, () => on) });
      on = true;
      c.fail.eth_sendRawTransaction = {
        code: -32000,
        message: "insufficient funds for gas * price + value",
      };
      await k.keeper.tick();
      expect(k.keys()).toContain("balance:empty");
    },
    60_000,
  );
});

describe("N3: only an RPC of this chain, at this time", () => {
  test("a second RPC of another chain that was silent at the start is never used", async () => {
    const c = new StubChain();
    c.now = -7_000;
    let up = false;
    let ms = 0;
    const asked: string[] = [];
    const k = await boot(c, {
      RPC_URL: front(c, { ms: () => ms }),
      // Another chain: its own id, far more blocks, no contracts and no logs; the same time.
      RPC_URL_SECONDARY: front(c, {
        say: (r) => {
          if (!up) return { error: { code: -32603, message: "starting" } };
          asked.push(r.method);
          if (r.method === "eth_chainId") return { result: "0x1" };
          if (r.method === "eth_getBlockByNumber") {
            const block = (c.answer(r) as { result: object }).result;
            return { result: { ...block, number: "0x2faf080" } };
          }
          return { result: r.method === "eth_getLogs" ? [] : "0x" };
        },
      }),
    });
    await k.keeper.tick();
    up = true;
    for (const slow of [130, 0, 130]) {
      ms = slow;
      c.now += 60;
      await k.keeper.tick();
    }
    ms = 0;
    for (let i = 0; i < 5; i++) c.trade(addr(0xbb00 + i));
    await k.keeper.tick();
    await k.keeper.tick();
    expect(k.keeper.memory().traders).toBe(5);
    expect([...new Set(asked)].sort()).toEqual(["eth_chainId", "eth_getBlockByNumber"]);
    expect(k.lines.find((l) => l.alert === "rpcDown:secondary")?.msg).toContain("another chain");
  }, 60_000);

  test("a head an hour ahead of the clock is not followed; half a minute is a clock's fault", async () => {
    const c = new StubChain();
    c.now = -600;
    let ahead = 0;
    const k = await boot(c, {
      RPC_URL_SECONDARY: front(c, { now: () => (ahead ? c.now + ahead : undefined) }),
    });
    await k.keeper.tick();
    // A minute later each time: that is how often the two are compared while all is well.
    c.now += 60;
    ahead = 3_600;
    expect((await k.keeper.tick()).now).toBe(CLOSE - 540);
    c.now += 60;
    ahead = 45;
    expect((await k.keeper.tick()).now).toBe(CLOSE - 435);
  }, 30_000);
});

describe("N4: the queue is worked off down to half the reserve", () => {
  const run = async (milliEth: bigint) => {
    const c = new StubChain([liveView(0, T1)]);
    c.now = 310;
    c.balance = milliEth * 10n ** 15n;
    c.queue.tail = 1;
    c.refuse.listDay = "QueuePending";
    // The reserve of chain 8453 at 1 gwei: 0.05 ETH.
    const env = { RPC_URL_SECONDARY: c.secondaryUrl, START_BLOCK: "1", MAX_FEE_GWEI: "1" };
    const k = await boot(c, env, {}, 8453);
    for (; c.now < 900; c.now += 60) {
      await k.keeper.tick();
      if (c.queue.head === 1) c.refuse.listDay = undefined;
    }
    return k;
  };

  test("one request that waits does not stop the listing at 0.049 ETH, and the alert is critical all the same", async () => {
    const k = await run(49n);
    expect(k.calls()).toContain("processQueue");
    expect(k.calls()).toContain("listDay");
    expect(k.keys()).toContain("balance");
  }, 30_000);

  test("below 0.025 ETH the rest is for settling", async () => {
    expect((await run(26n)).calls()).toContain("processQueue");
    expect((await run(25n)).calls()).toEqual(["settleClose", "settleMarkets", "sweep"]);
  }, 60_000);
});

describe("an RPC that asks for a token when it does not know a transaction", () => {
  /** Past the bell, with a transaction timeout of a second. */
  const start = async (
    o: { second?: boolean; without?: "silent" | "refuses"; env?: Record<string, string> } = {},
  ) => {
    const c = new StubChain();
    c.now = 600;
    const asked = { primary: [] as string[], secondary: [] as string[] };
    const heard = (who: keyof typeof asked) => (r: Rpc) => {
      asked[who].push(r.method);
      return undefined;
    };
    let gone = false;
    const second = front(c, {
      down: () => gone && o.without === "silent",
      say: (r) => {
        heard("secondary")(r);
        return gone && o.without === "refuses"
          ? { error: { code: -32000, message: "your plan has ended" } }
          : undefined;
      },
    });
    const k = await boot(
      c,
      {
        RPC_URL: front(c, { asksForToken: true, say: heard("primary") }),
        ...(o.second && { RPC_URL_SECONDARY: second }),
        TX_TIMEOUT_SECONDS: "1",
        ...o.env,
      },
      { tickBudgetMs: 700 },
    );
    gone = true;
    return { c, asked, ...k };
  };
  const raised = (k: { keys(): string[] }) =>
    k.keys().filter((x) => !/^(txPending|noDayFinal|headStale|noTokens)/.test(x));

  test.each(["primary", "secondary"])(
    "beside a good one the day is settled, each step once, and nobody is said to be down (TX_RPC %s)",
    async (TX_RPC) => {
      const k = await start({ second: true, env: { TX_RPC } });
      for (let i = 0; i < 5; i++) {
        await k.keeper.tick();
        k.c.now += 60;
      }
      expect(k.calls()).toEqual(["settleClose", "settleMarkets", "sweep", "listDay"]);
      expect(k.c.mined.map((t) => t.nonce)).toEqual([0, 1, 2, 3]);
      expect(raised(k).filter((x) => x.startsWith("rpc"))).toEqual([]);
      const sends = (who: string[]) => who.filter((m) => m === "eth_sendRawTransaction").length;
      expect([sends(k.asked.primary), sends(k.asked.secondary)]).toEqual(
        TX_RPC === "primary" ? [4, 0] : [0, 4],
      );
      // What is known about a transaction comes from the node that has it.
      if (TX_RPC === "secondary")
        expect(k.asked.primary.filter((m) => m.startsWith("eth_getTransaction"))).toEqual([]);
    },
    60_000,
  );

  test("by itself: a transaction that waits is sent once, and its receipt is taken when it is mined", async () => {
    const k = await start({ env: { TX_TIMEOUT_SECONDS: "60" } });
    k.c.automine = false;
    expect((await k.keeper.tick()).results.map((x) => x.status)).toEqual(["pending"]);
    expect((await k.keeper.tick()).results).toEqual([]);
    expect(k.calls()).toEqual(["settleClose"]);
    k.c.automine = true;
    k.c.mine();
    expect((await k.keeper.tick()).results[0]).toMatchObject({
      status: "sent",
      action: { kind: "settleClose" },
    });
    expect(k.c.mined.map((t) => t.nonce)).toEqual(k.c.mined.map((_, i) => i));
  }, 30_000);

  test("by itself: the older version is the one that was mined, and the step goes on", async () => {
    const k = await start();
    k.c.automine = false;
    await k.keeper.tick();
    const [old] = k.c.mempool;
    await Bun.sleep(1_000);
    await k.keeper.tick();
    expect(k.c.mempool[0]?.hash).not.toBe(old?.hash as never);
    k.c.mempool = old ? [old] : [];
    k.c.automine = true;
    k.c.mine();
    expect((await k.keeper.tick()).results[0]).toMatchObject({ status: "sent", hash: old?.hash });
  }, 30_000);

  test("by itself: a send that it refuses is not waited for, and the next one has the same nonce", async () => {
    const k = await start();
    k.c.fail.eth_sendRawTransaction = { code: -32000, message: "insufficient funds for gas" };
    expect((await k.keeper.tick()).results[0]?.status).toBe("alert");
    k.c.fail.eth_sendRawTransaction = undefined;
    k.c.now += 90;
    await k.keeper.tick();
    expect(k.c.mined[0]).toMatchObject({ nonce: 0, call: "settleClose" });
  }, 30_000);

  test.each(["silent", "refuses"] as const)(
    "TX_RPC names one that is %s all evening: the other one sends and has the receipts, each step once",
    async (without) => {
      const k = await start({ second: true, without, env: { TX_RPC: "secondary" } });
      // The opening transaction waits: nothing is sent behind it, and nothing twice.
      k.c.automine = false;
      expect((await k.keeper.tick()).results.map((x) => x.status)).toEqual(["pending"]);
      await k.keeper.tick();
      expect(new Set(k.c.mempool.map((t) => t.nonce))).toEqual(new Set([0]));
      k.c.automine = true;
      k.c.mine();
      for (let i = 0; i < 6; i++) {
        await k.keeper.tick();
        k.c.now += 60;
      }
      expect(k.c.mined.map((t) => t.call)).toEqual([
        "settleClose",
        "settleMarkets",
        "sweep",
        "listDay",
      ]);
      expect(k.c.mined.map((t) => t.nonce)).toEqual([0, 1, 2, 3]);
      expect(k.c.day(T1).close.final_).toBe(true);
      expect(k.asked.primary).toContain("eth_getTransactionReceipt");
      // The one that is silent is said to be down. The other one is not.
      expect(raised(k)).not.toContain("rpcDown:primary");
      if (without === "silent") expect(raised(k)).toContain("rpcDown:secondary");
    },
    60_000,
  );
});

test("the only RPC that answers gives 25 requests a second: a keeper with six stocks still does its evening", async () => {
  const six = Array.from({ length: 6 }, (_, i) => addr(0xa1 + i));
  const c = new StubChain(six);
  c.now = 600;
  let gone = false;
  const k = await boot(c, {
    RPC_URL: front(c, { down: () => gone }),
    RPC_URL_SECONDARY: front(c, { perSecond: 25 }),
    TX_RPC: "secondary",
  });
  gone = true;
  for (let i = 0; i < 6; i++) {
    await k.keeper.tick();
    c.now += 60;
  }
  const n = (call: string) => k.calls().filter((x) => x === call).length;
  expect([n("settleClose"), n("settleMarkets"), n("sweep"), n("listDay")]).toEqual([6, 6, 6, 6]);
  expect(k.keys()).toContain("rpcDown:primary");
}, 240_000);
