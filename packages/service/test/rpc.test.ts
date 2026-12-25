// Against a node that behaves as public RPCs were measured to in December 2026: a plan of ten blocks, a pool with nodes that are
// behind, state that is forgotten, few addresses in a request for logs, and a limit of requests a second that counts each one
// in a batch (Base).
import { afterEach, describe, expect, test } from "bun:test";
import { type Address, createPublicClient, type PublicClient, parseAbiItem } from "viem";
import {
  checkLogs,
  connect,
  connectRead,
  headsOf,
  isNodeBehind,
  isPagingError,
  isRateLimited,
  isStateUnavailable,
  type LogFilter,
  LogPager,
  probeArchive,
  rawGetLogs,
  rpcHttp,
  runCheck,
} from "../src/index.ts";
import { contractAt, type FakeRpc, fakeRpc } from "../src/testing.ts";

const open: FakeRpc[] = [];
const rpc = (o: Partial<FakeRpc> = {}) => {
  const r = Object.assign(fakeRpc({ path: "/v2/Pr0viderKey" }), o);
  open.push(r);
  return r;
};
afterEach(() => {
  for (const r of open.splice(0)) r.stop();
});
const EV = parseAbiItem("event Ping(uint256 n)");
const MARKETS: LogFilter = { name: "markets", events: [EV] };
const CORE: LogFilter = { name: "core", address: [contractAt(0xee)], events: [EV] };
const FACTORY = contractAt(0xf0);
const logsOf = (r: FakeRpc) =>
  rawGetLogs(createPublicClient({ transport: rpcHttp(r.url, { batchSize: 100, retryCount: 0 }) }));
const range = (f: LogFilter, fromBlock: bigint, toBlock: bigint) => ({ ...f, fromBlock, toBlock });
const errorOf = (p: Promise<unknown>) =>
  p.then(
    () => expect.unreachable(),
    (e) => e as Error,
  );

describe("event logs from a pool with nodes that are behind", () => {
  test("a range that the node cuts in silence is refused, not taken for one without events", async () => {
    const r = rpc({ events: [990n, 998n], behind: 5n });
    const e = await errorOf(logsOf(r)(range(MARKETS, 900n, 1_000n)));
    expect([isNodeBehind(e), isPagingError(e)]).toEqual([true, false]);
    expect(e.message).not.toContain("Pr0vider");
    // What the node has is whole.
    expect(await logsOf(r)(range(MARKETS, 900n, 995n))).toHaveLength(1);
    r.behind = 0n;
    const all = await logsOf(r)(range(MARKETS, 900n, 1_000n));
    expect(all.map((l) => l.blockNumber)).toEqual([990n, 998n]);
  });

  test("its refusal of a range by address says the same", async () => {
    const e = await errorOf(logsOf(rpc({ behind: 5n }))(range(CORE, 900n, 1_000n)));
    expect([isNodeBehind(e), isPagingError(e)]).toEqual([true, false]);
  });

  test("the pager waits, asks for the same range again and loses no event", async () => {
    const r = rpc({ events: [998n], behind: 5n });
    const sleeps: number[] = [];
    const pager = new LogPager({
      getLogs: logsOf(r),
      filters: [MARKETS, CORE],
      initialSpan: 50n,
      sleep: async (ms) => {
        sleeps.push(ms);
        if (sleeps.length === 3) r.behind = 0n;
      },
    });
    const page = await pager.page(960n, 1_000n);
    expect([page.to, page.logs.length, pager.span]).toEqual([1_000n, 2, 50n]);
    expect(sleeps).toEqual([1_000, 1_000, 1_000]);
  });

  test("a node that stays behind fails the page, and the span is as before", async () => {
    let slept = 0;
    const pager = new LogPager({
      getLogs: logsOf(rpc({ behind: 5n })),
      filters: [MARKETS],
      initialSpan: 50n,
      sleep: async () => void slept++,
    });
    expect(isNodeBehind(await errorOf(pager.page(960n, 1_000n)))).toBe(true);
    expect([slept, pager.span]).toEqual([10, 50n]);
  });

  test("the indexer's client and the keeper's both refuse a cut range", async () => {
    const [a, b] = [rpc({ events: [998n], behind: 5n }), rpc({ logSpan: 10n })];
    const both = { rpcUrl: a.url, rpcUrl2: b.url, rpcBatchSize: 100 };
    const read = await connectRead(both);
    const keeper = await connect({ ...both, privateKey: `0x${"11".repeat(32)}` });
    b.asked.clear();
    for (const client of [read.client, keeper.client])
      expect(isNodeBehind(await errorOf(rawGetLogs(client)(range(MARKETS, 900n, 1_000n))))).toBe(
        true,
      );
    // A moment helps, not the other RPC.
    expect(b.asked.has("eth_getLogs")).toBe(false);
  }, 20_000);
});

describe("a plan that allows ten blocks", () => {
  test("the pager comes down to a range that is served", async () => {
    const r = rpc({ logSpan: 10n, events: [905n] });
    const pager = new LogPager({
      getLogs: logsOf(r),
      filters: [MARKETS],
      initialSpan: 2_000n,
      sleep: async () => {},
    });
    const page = await pager.page(900n, 1_000n);
    expect([page.to - page.from + 1n <= 10n, page.logs.length]).toEqual([true, 1]);
  });

  test("another -32600 is no paging error", async () => {
    const e = Object.assign(await errorOf(logsOf(rpc({ logSpan: 10n }))(range(MARKETS, 1n, 99n))));
    expect(isPagingError(e)).toBe(true);
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (q) => {
        const body = (await q.json()) as { id: number }[];
        const error = { code: -32600, message: "invalid request" };
        return Response.json(
          body.map(({ id }) => ({ jsonrpc: "2.0", id, error })),
          { status: 400 },
        );
      },
    });
    const getLogs = logsOf({ url: `http://127.0.0.1:${server.port}` } as FakeRpc);
    expect(isPagingError(await errorOf(getLogs(range(MARKETS, 1n, 99n))))).toBe(false);
    server.stop(true);
  });

  test("the check says so, with the code and without the URL", async () => {
    const run = async (r: FakeRpc, startBlock = 900n) => {
      const lines: string[] = [];
      const code = await runCheck(
        "test",
        async (c) =>
          void (await checkLogs(c, {
            rpcUrl: r.url,
            filters: [CORE, MARKETS],
            startBlock,
            span: 200n,
            confirmations: 10,
            pauseMs: 1,
          })),
        { write: (l) => lines.push(l) },
      );
      return [code, lines[0]];
    };
    expect(await run(rpc())).toEqual([
      0,
      "  ok       event logs on RPC_URL (200 blocks in one request)",
    ]);
    const [code, line] = await run(rpc({ logSpan: 10n }));
    expect(code).toBe(1);
    expect(line).toContain("eth_getLogs over 200 blocks is refused (code -32600)");
    expect(line).not.toContain("http");
    expect((await run(rpc({ behind: 10n })))[0]).toBe(0);
    expect((await run(rpc({ behind: 50n })))[1]).toContain("stay behind");
  }, 20_000);
});

describe("old state from the second RPC", () => {
  const token = (client: PublicClient, blockNumber?: bigint) =>
    client.getBalance({ address: FACTORY as Address, blockNumber });
  test("what the primary has forgotten is asked there; what it answers is not", async () => {
    const [now, old] = [rpc({ keeps: 100n, balance: 1n }), rpc({ balance: 2n, logSpan: 10n })];
    const { client } = await connectRead({ rpcUrl: now.url, rpcUrl2: old.url, rpcBatchSize: 100 });
    old.asked.clear();
    expect(await token(client)).toBe(1n);
    expect(await token(client, 950n)).toBe(1n);
    await rawGetLogs(client)(range(MARKETS, 1n, 1_000n));
    expect([...old.asked]).toEqual([]);
    expect(await token(client, 500n)).toBe(2n);
    expect(await probeArchive(client, 500n)).toBe(true);
    // When it does not know either, that is said as it is.
    old.keeps = 100n;
    expect(await probeArchive(client, 500n)).toBe(false);
  });

  test("the indexer goes on through it while the primary is down, logs included, and starts without the primary", async () => {
    const [now, other] = [rpc({ balance: 1n }), rpc({ balance: 2n, events: [990n] })];
    const cfg = { rpcUrl: now.url, rpcUrl2: other.url, rpcBatchSize: 100 };
    const { client } = await connectRead(cfg);
    now.broken = true;
    expect(await token(client)).toBe(2n);
    expect(await rawGetLogs(client)(range(CORE, 900n, 1_000n))).toHaveLength(1);
    expect((await connectRead(cfg)).chainId).toBe(8453);
  }, 20_000);

  test("two RPCs of different chains are refused at the start; one that was silent then never answers", async () => {
    const [now, old] = [rpc({ keeps: 100n }), rpc({ chainId: 1 })];
    const cfg = { rpcUrl: now.url, rpcUrl2: old.url, rpcBatchSize: 100 };
    await expect(connectRead(cfg)).rejects.toThrow("different chains");
    old.broken = true;
    const { client } = await connectRead(cfg);
    Object.assign(old, { broken: false });
    old.asked.clear();
    await expect(token(client, 500n)).rejects.toThrow();
    expect(old.asked.has("eth_getBalance")).toBe(false);
  }, 20_000);

  test("its head is asked for once a minute, and the distance holds in between", async () => {
    const [a, b] = [rpc(), rpc({ head: 1_003n })];
    let t = 0;
    const of = (r: FakeRpc) =>
      createPublicClient({ transport: rpcHttp(r.url, { batchSize: 100, retryCount: 0 }) });
    const heads = headsOf(
      { client: of(a) as PublicClient, client2: of(b) as PublicClient },
      { now: () => t },
    );
    b.age = 41;
    expect(await heads()).toMatchObject({ primary: 1_000n, secondary: 1_003n, apart: 40 });
    a.head = 1_100n;
    t = 59_999;
    expect(await heads()).toMatchObject({ primary: 1_100n, secondary: 1_103n, apart: 40 });
    expect(b.count.eth_getBlockByNumber).toBe(1);
    t = 60_000;
    expect(await heads()).toMatchObject({ primary: 1_100n, secondary: 1_003n });
    b.broken = true;
    t = 120_000;
    expect(await heads()).toMatchObject({ primary: 1_100n, secondary: null, secondaryDown: true });
  });
});

describe("few addresses in one request, and none refused", () => {
  const at = (n: number) => contractAt(0x1000 + n);
  test("a long list is asked in parts; what the first logs name is asked in the same page", async () => {
    const r = rpc({ logAddresses: 10, events: [950n] });
    let given: number | undefined;
    const pager = new LogPager({
      getLogs: logsOf(r),
      filters: [CORE],
      follow: (logs) => {
        given = logs.length;
        return [
          { name: "markets", address: Array.from({ length: 23 }, (_, i) => at(i)), events: [EV] },
        ];
      },
    });
    const page = await pager.page(900n, 1_000n);
    // One request for the core contracts and three for 23 markets; the fake finds the event for each.
    expect([r.count.eth_getLogs, given, page.logs.length]).toEqual([4, 1, 4]);
  });

  test("an empty list of addresses asks nothing: a node would take it for any address", async () => {
    const r = rpc({ logAddresses: 10 });
    const pager = new LogPager({
      getLogs: logsOf(r),
      filters: [CORE],
      follow: () => [{ name: "markets", address: [], events: [EV] }],
    });
    await pager.page(900n, 1_000n);
    expect(r.count.eth_getLogs).toBe(1);
  });

  test("a request that no smaller range can cure fails at once and keeps the span", async () => {
    const r = rpc({ logAddresses: 10 });
    for (const [filter, maxAddresses] of [
      [MARKETS, 10],
      [{ ...CORE, address: Array.from({ length: 11 }, (_, i) => at(i)) }, 100],
    ] as const) {
      const pager = new LogPager({
        getLogs: logsOf(r),
        filters: [filter],
        maxAddresses,
        initialSpan: 50n,
        sleep: async () => expect.unreachable(),
      });
      expect(isPagingError(await errorOf(pager.page(900n, 1_000n)))).toBe(false);
      expect(pager.span).toBe(50n);
    }
  });

  test("a part that fails fails the whole page: a missing part is never taken for no events", async () => {
    const r = rpc({ events: [950n] });
    const whole = logsOf(r);
    let n = 0;
    const pager = new LogPager({
      getLogs: (q, signal) =>
        ++n === 3 ? Promise.reject(new Error("connection refused")) : whole(q, signal),
      filters: [CORE],
      follow: () => [
        { name: "markets", address: Array.from({ length: 30 }, (_, i) => at(i)), events: [EV] },
      ],
    });
    await expect(pager.page(900n, 1_000n)).rejects.toThrow("connection refused");
  });
});

describe("a limit of requests a second that counts each one in a batch", () => {
  const client = (r: FakeRpc, impatient = false) =>
    createPublicClient({
      transport: rpcHttp(r.url, { batchSize: 100, retryCount: 0, impatient, limitPauseMs: 1_000 }),
    });
  test("the refused ones are asked again, until all have an answer", async () => {
    const r = rpc({ perSecond: 25 });
    const c = client(r);
    const all = await Promise.all(
      Array.from({ length: 60 }, () => c.getBalance({ address: FACTORY })),
    );
    expect(all).toHaveLength(60);
  }, 20_000);

  test("who has a pace of its own hears of it at once; it is no paging error", async () => {
    const r = rpc({ perSecond: 0 });
    const t0 = performance.now();
    const e = await errorOf(client(r, true).getBalance({ address: FACTORY }));
    expect([isRateLimited(e), isPagingError(e), performance.now() - t0 < 900]).toEqual([
      true,
      false,
      true,
    ]);
    expect(
      isRateLimited(
        await errorOf(
          client(rpc({ logSpan: 1n }), true).request({
            method: "eth_getLogs",
            params: [{ fromBlock: "0x1", toBlock: "0x9" }],
          }),
        ),
      ),
    ).toBe(false);
  });
});

test("a provider that wants a token for old state has none for us: the other one is asked", async () => {
  const { BaseError } = await import("viem");
  const e = new BaseError("RPC Request failed.", {
    details: "Archive requests require a personal token. Get one at: https://rpc.example",
  });
  expect(isStateUnavailable(e)).toBe(true);
});
