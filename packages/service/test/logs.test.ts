import { describe, expect, test } from "bun:test";
import {
  createPublicClient,
  HttpRequestError,
  http,
  type Log,
  parseAbiItem,
  RpcRequestError,
  TimeoutError,
} from "viem";
import { jsonLogger } from "../src/log.ts";
import {
  isPagingError,
  LOG_SPAN_MAX,
  type LogFilter,
  LogPager,
  LogsUnpageableError,
  NEAR_CAP_LOGS,
  rawGetLogs,
} from "../src/logs.ts";

const URL = "https://user:secret-key@rpc.example/v1/secret-key";
const EV = parseAbiItem("event Ping(uint256 n)");
const CORE: LogFilter = {
  name: "core",
  address: ["0x00000000000000000000000000000000000000c1"],
  events: [EV],
};
const MARKETS: LogFilter = { name: "markets", events: [EV] };
const logsOf = (n: number) => Array.from({ length: n }, () => ({}) as Log);
const errors: Record<string, () => Error> = {
  limit: () =>
    new RpcRequestError({
      body: { method: "eth_getLogs" },
      error: { code: -32005, message: "query returned more than 10000 results" },
      url: URL,
    }),
  range: () =>
    new RpcRequestError({
      body: { method: "eth_getLogs" },
      error: { code: -32602, message: "block range too large, max 2000" },
      url: URL,
    }),
  size: () => new HttpRequestError({ status: 413, url: URL, details: "payload too large" }),
  timeout: () => new TimeoutError({ body: {}, url: URL }),
};

function stub(plan: (from: bigint, to: bigint, call: number) => Log[] | Error) {
  const calls: { from: bigint; to: bigint }[] = [];
  const getLogs = async (q: { fromBlock: bigint; toBlock: bigint }) => {
    calls.push({ from: q.fromBlock, to: q.toBlock });
    const r = plan(q.fromBlock, q.toBlock, calls.length);
    if (r instanceof Error) throw r;
    return r;
  };
  return { calls, getLogs };
}
const noSleep = async () => {};

describe("LogPager", () => {
  for (const [name, make] of Object.entries(errors)) {
    test(`halves on a ${name} error, pauses and retries the page`, async () => {
      const s = stub((_f, _t, call) => (call === 1 ? make() : []));
      const sleeps: number[] = [];
      const p = new LogPager({
        getLogs: s.getLogs,
        filters: [CORE],
        sleep: async (ms) => void sleeps.push(ms),
      });
      const page = await p.page(1n, 1_000_000n);
      expect(sleeps).toEqual([250]);
      expect(s.calls.map((c) => [c.from, c.to])).toEqual([
        [1n, 2_000n],
        [1n, 1_000n],
      ]);
      expect([page.from, page.to, p.span]).toEqual([1n, 1_000n, 1_000n]);
    });
  }

  test("a page that hangs is a timeout: its requests are aborted before the next try", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    let atRetry: (boolean | undefined)[] = [];
    const p = new LogPager({
      getLogs: (_q, signal) => {
        signals.push(signal);
        if (signals.length === 2) return new Promise<Log[]>(() => {});
        if (signals.length === 3) atRetry = signals.map((x) => x?.aborted);
        return Promise.resolve([]);
      },
      filters: [CORE, MARKETS],
      timeoutMs: 20,
      sleep: noSleep,
    });
    expect((await p.page(1n, 10_000n)).to).toBe(1_000n);
    expect(atRetry).toEqual([true, true, false]);
    // The page that came through leaves nothing to abort.
    expect(signals.map((x) => x?.aborted)).toEqual([true, true, false, false]);
  });

  test("a request that fails aborts the page's other request, whatever the error", async () => {
    for (const e of [(errors.range as () => Error)(), new Error("connection refused")]) {
      const signals: (AbortSignal | undefined)[] = [];
      const p = new LogPager({
        getLogs: (_q, signal) => {
          signals.push(signal);
          if (signals.length === 1) return new Promise<Log[]>(() => {});
          return signals.length === 2 ? Promise.reject(e) : Promise.resolve([]);
        },
        filters: [CORE, MARKETS],
        sleep: noSleep,
      });
      await p.page(1n, 10n).catch(() => {});
      expect(signals[0]?.aborted).toBe(true);
    }
  });

  test("rawGetLogs: the abort closes the HTTP request and stops viem's own retries", async () => {
    let requests = 0;
    let closed = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        requests += 1;
        const { id } = (await req.json()) as { id: number };
        if (requests > 1) return Response.json({ jsonrpc: "2.0", id, result: [] });
        await new Promise<void>((done) => req.signal.addEventListener("abort", () => done()));
        closed += 1;
        return new Response();
      },
    });
    try {
      const client = createPublicClient({
        transport: http(`http://127.0.0.1:${server.port}`, { retryCount: 2, retryDelay: 1 }),
      });
      const p = new LogPager({
        getLogs: rawGetLogs(client),
        filters: [CORE],
        timeoutMs: 100,
        sleep: noSleep,
      });
      expect((await p.page(1n, 10n)).logs).toEqual([]);
      for (let i = 0; i < 100 && closed === 0; i++) await Bun.sleep(10);
      expect([requests, closed]).toEqual([2, 1]);
    } finally {
      await server.stop(true);
    }
  });

  test("the pause after an error doubles from 250 ms to at most 4 s, and a clean page resets it", async () => {
    // Seven refusals and a clean page, then one refusal and a clean page.
    const s = stub((_f, _t, call) =>
      call <= 7 || call === 9 ? (errors.limit as () => Error)() : [],
    );
    const sleeps: number[] = [];
    const p = new LogPager({
      getLogs: s.getLogs,
      filters: [CORE],
      sleep: async (ms) => void sleeps.push(ms),
    });
    const a = await p.page(1n, 1_000_000n);
    expect(sleeps).toEqual([250, 500, 1_000, 2_000, 4_000, 4_000, 4_000]);
    await p.page(a.to + 1n, 1_000_000n);
    expect(sleeps.slice(7)).toEqual([250]);
  });

  test("a page near the cap is not a clean page: the pause goes on doubling after it", async () => {
    const s = stub((_f, _t, call) =>
      call === 2 ? logsOf(NEAR_CAP_LOGS) : call <= 3 ? (errors.limit as () => Error)() : [],
    );
    const sleeps: number[] = [];
    const p = new LogPager({
      getLogs: s.getLogs,
      filters: [CORE],
      sleep: async (ms) => void sleeps.push(ms),
    });
    const a = await p.page(1n, 1_000_000n);
    await p.page(a.to + 1n, 1_000_000n);
    expect(sleeps).toEqual([250, 500]);
  });

  test("a page that starts after the target is refused before any request", async () => {
    const s = stub(() => []);
    const p = new LogPager({ getLogs: s.getLogs, filters: [CORE] });
    await expect(p.page(11n, 10n)).rejects.toBeInstanceOf(RangeError);
    expect(s.calls).toEqual([]);
    expect(await p.page(10n, 10n)).toMatchObject({ from: 10n, to: 10n });
  });

  test("without a maxSpan the span grows to LOG_SPAN_MAX and stays there", async () => {
    const s = stub(() => []);
    const p = new LogPager({ getLogs: s.getLogs, filters: [CORE], initialSpan: 60_000n });
    let from = 1n;
    const spans: bigint[] = [];
    for (let i = 0; i < 9; i++) {
      const pg = await p.page(from, 10_000_000n);
      spans.push(pg.to - pg.from + 1n);
      from = pg.to + 1n;
    }
    expect(LOG_SPAN_MAX).toBe(100_000n);
    expect(spans.slice(3)).toEqual([60_000n, ...Array(5).fill(LOG_SPAN_MAX)]);
    expect(p.span).toBe(LOG_SPAN_MAX);
  });

  test("doubles after 4 clean pages, up to the maximum", async () => {
    const s = stub(() => []);
    const p = new LogPager({ getLogs: s.getLogs, filters: [CORE], maxSpan: 5_000n });
    const spans: bigint[] = [];
    let from = 1n;
    for (let i = 0; i < 9; i++) {
      const pg = await p.page(from, 10_000_000n);
      spans.push(pg.to - pg.from + 1n);
      from = pg.to + 1n;
    }
    expect(spans).toEqual([2_000n, 2_000n, 2_000n, 2_000n, 4_000n, 4_000n, 4_000n, 4_000n, 5_000n]);
  });

  test("exactly NEAR_CAP_LOGS logs halve the next span; one log less does not", async () => {
    expect(NEAR_CAP_LOGS).toBe(9_000);
    for (const [n, next] of [
      [NEAR_CAP_LOGS, 1_000n],
      [NEAR_CAP_LOGS - 1, 2_000n],
    ] as const) {
      const s = stub((_f, _t, call) => (call === 1 ? logsOf(n) : []));
      const p = new LogPager({ getLogs: s.getLogs, filters: [CORE] });
      const a = await p.page(1n, 1_000_000n);
      const b = await p.page(a.to + 1n, 1_000_000n);
      expect(a.logs.length).toBe(n);
      expect(b.to - b.from + 1n).toBe(next);
    }
  });

  test("both filters run over the same range and their logs are merged", async () => {
    const s = stub(() => logsOf(2));
    const p = new LogPager({ getLogs: s.getLogs, filters: [CORE, MARKETS] });
    const page = await p.page(10n, 20n);
    expect(page.logs.length).toBe(4);
    expect(s.calls).toEqual([
      { from: 10n, to: 20n },
      { from: 10n, to: 20n },
    ]);
  });

  test("never skips a block", async () => {
    const failAt = new Set([2, 3, 7, 12, 13]);
    const s = stub((_f, _t, call) => (failAt.has(call) ? (errors.range as () => Error)() : []));
    const p = new LogPager({ getLogs: s.getLogs, filters: [CORE], sleep: noSleep });
    const target = 50_000n;
    let from = 1n;
    while (from <= target) {
      const pg = await p.page(from, target);
      expect(pg.from).toBe(from);
      expect(pg.to <= target).toBe(true);
      from = pg.to + 1n;
    }
    expect(from).toBe(target + 1n);
  });

  test("at a span of one block a persistent error raises logsUnpageable, backs off and stays put", async () => {
    const s = stub(() => (errors.limit as () => Error)());
    const seen: [bigint, number][] = [];
    const sleeps: number[] = [];
    const p = new LogPager({
      getLogs: s.getLogs,
      filters: [CORE],
      initialSpan: 1n,
      onUnpageable: (b, n) => seen.push([b, n]),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    await expect(p.page(5n, 100n)).rejects.toBeInstanceOf(LogsUnpageableError);
    await expect(p.page(5n, 100n)).rejects.toBeInstanceOf(LogsUnpageableError);
    expect(seen).toEqual([
      [5n, 1],
      [5n, 2],
    ]);
    expect(sleeps).toEqual([2_000, 4_000]);
    expect(s.calls.every((c) => c.from === 5n && c.to === 5n)).toBe(true);
  });

  test("the wait at a span of one block is capped at 60 s, and a page that comes through restarts the count", async () => {
    let refuse = true;
    const s = stub(() => (refuse ? (errors.limit as () => Error)() : []));
    const seen: number[] = [];
    const sleeps: number[] = [];
    const p = new LogPager({
      getLogs: s.getLogs,
      filters: [CORE],
      initialSpan: 1n,
      onUnpageable: (_b, n) => seen.push(n),
      sleep: async (ms) => void sleeps.push(ms),
    });
    const fail = () => expect(p.page(5n, 100n)).rejects.toBeInstanceOf(LogsUnpageableError);
    for (let i = 0; i < 8; i++) await fail();
    expect(sleeps).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000]);
    refuse = false;
    expect((await p.page(5n, 100n)).to).toBe(5n);
    refuse = true;
    await fail();
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 1]);
    expect(sleeps.at(-1)).toBe(2_000);
  });

  test("another error is thrown as it is and keeps the span", async () => {
    const s = stub(() => new Error("connection refused"));
    const p = new LogPager({ getLogs: s.getLogs, filters: [CORE] });
    await expect(p.page(1n, 10n)).rejects.toThrow("connection refused");
    expect(p.span).toBe(2_000n);
  });

  test("log lines never hold the RPC URL", async () => {
    const lines: string[] = [];
    const all = Object.values(errors);
    const s = stub((_f, _t, call) => (call <= all.length ? (all[call - 1] as () => Error)() : []));
    const p = new LogPager({
      getLogs: s.getLogs,
      filters: [CORE],
      log: jsonLogger((l) => lines.push(l), "debug"),
      sleep: noSleep,
    });
    await p.page(1n, 1_000_000n);
    expect(lines.length).toBe(4);
    for (const l of lines) expect(l).not.toContain("secret-key");
  });

  test("a persistent near-cap page at a span of one block keeps the span and makes progress", async () => {
    const s = stub(() => logsOf(9_000));
    const p = new LogPager({ getLogs: s.getLogs, filters: [CORE], initialSpan: 1n });
    let from = 7n;
    for (let i = 0; i < 3; i++) {
      const pg = await p.page(from, 100n);
      expect([pg.from, pg.to, p.span]).toEqual([from, from, 1n]);
      from = pg.to + 1n;
    }
    expect(from).toBe(10n);
  });

  test("a near-cap halve resets the clean count: regrowth needs 4 clean pages after it", async () => {
    const s = stub((_f, _t, call) => (call === 3 ? logsOf(9_000) : []));
    const p = new LogPager({ getLogs: s.getLogs, filters: [CORE] });
    const spans: bigint[] = [];
    let from = 1n;
    for (let i = 0; i < 8; i++) {
      const pg = await p.page(from, 10_000_000n);
      spans.push(pg.to - pg.from + 1n);
      from = pg.to + 1n;
    }
    expect(spans).toEqual([2_000n, 2_000n, 2_000n, 1_000n, 1_000n, 1_000n, 1_000n, 2_000n]);
  });

  test("an error halve resets the clean count: regrowth needs 4 clean pages after it", async () => {
    const s = stub((_f, _t, call) => (call === 4 ? (errors.range as () => Error)() : []));
    const p = new LogPager({ getLogs: s.getLogs, filters: [CORE], sleep: noSleep });
    const spans: bigint[] = [];
    let from = 1n;
    for (let i = 0; i < 8; i++) {
      const pg = await p.page(from, 10_000_000n);
      spans.push(pg.to - pg.from + 1n);
      from = pg.to + 1n;
    }
    expect(spans).toEqual([2_000n, 2_000n, 2_000n, 1_000n, 1_000n, 1_000n, 1_000n, 2_000n]);
  });

  test("-32000 and -32614 count when the text names a limit, size or range", () => {
    const rpc = (code: number, message: string) =>
      new RpcRequestError({ body: { method: "eth_getLogs" }, error: { code, message }, url: URL });
    for (const code of [-32000, -32614])
      for (const m of [
        "query exceeds max results 20000",
        "response size exceeded",
        "too many logs",
        "limit exceeded",
        "block range is too wide",
      ])
        expect(isPagingError(rpc(code, m))).toBe(true);
    for (const code of [-32000, -32614])
      for (const m of ["header not found", "nonce too low", "execution reverted"])
        expect(isPagingError(rpc(code, m))).toBe(false);
  });

  test("viem errors that a smaller range cannot cure are not paging errors", () => {
    const invalid = new RpcRequestError({
      body: { method: "eth_getLogs" },
      error: { code: -32602, message: "invalid params" },
      url: URL,
    });
    const other = new RpcRequestError({
      body: { method: "eth_getLogs" },
      error: { code: -32601, message: "method not found, range" },
      url: URL,
    });
    const http500 = new HttpRequestError({ status: 500, url: URL, details: "internal error" });
    expect(isPagingError(invalid)).toBe(false);
    expect(isPagingError(other)).toBe(false);
    expect(isPagingError(http500)).toBe(false);
  });

  test("isPagingError is false for plain errors", () => {
    expect(isPagingError(new Error("range"))).toBe(false);
    expect(isPagingError((errors.size as () => Error)())).toBe(true);
  });
});
