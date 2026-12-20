import { describe, expect, test } from "bun:test";
import { HttpRequestError, type Log, parseAbiItem, RpcRequestError, TimeoutError } from "viem";
import { jsonLogger } from "../src/log.ts";
import { isPagingError, type LogFilter, LogPager, LogsUnpageableError } from "../src/logs.ts";

const URL = "https://user:secret-key@rpc.example/v1/secret-key";
const EV = parseAbiItem("event Ping(uint256 n)");
const CORE: LogFilter = {
  name: "core",
  address: ["0x00000000000000000000000000000000000000c1"],
  events: [EV],
};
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
    test(`halves on a ${name} error and retries the page at once`, async () => {
      const s = stub((_f, _t, call) => (call === 1 ? make() : []));
      const p = new LogPager({ getLogs: s.getLogs, filters: [CORE], sleep: noSleep });
      const page = await p.page(1n, 1_000_000n);
      expect(s.calls.map((c) => [c.from, c.to])).toEqual([
        [1n, 2_000n],
        [1n, 1_000n],
      ]);
      expect([page.from, page.to, p.span]).toEqual([1n, 1_000n, 1_000n]);
    });
  }

  test("a page that hangs is a timeout", async () => {
    let first = true;
    const p = new LogPager({
      getLogs: () => {
        if (first) {
          first = false;
          return new Promise<Log[]>(() => {});
        }
        return Promise.resolve([]);
      },
      filters: [CORE],
      timeoutMs: 20,
    });
    expect((await p.page(1n, 10_000n)).to).toBe(1_000n);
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

  test("a page holding 9,000 logs or more halves the next span", async () => {
    const s = stub((_f, _t, call) => (call === 1 ? logsOf(9_000) : []));
    const p = new LogPager({ getLogs: s.getLogs, filters: [CORE] });
    const a = await p.page(1n, 1_000_000n);
    const b = await p.page(a.to + 1n, 1_000_000n);
    expect(a.logs.length).toBe(9_000);
    expect(b.to - b.from + 1n).toBe(1_000n);
  });

  test("both filters run over the same range and their logs are merged", async () => {
    const s = stub(() => logsOf(2));
    const p = new LogPager({
      getLogs: s.getLogs,
      filters: [CORE, { name: "markets", events: [EV] }],
    });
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
