// The parts of the rehearsal that need no chain. scripts/test/e2e/dry-run.test.ts runs all of it.
import { afterAll, describe, expect, test } from "bun:test";
import { calendar } from "@closari/core";
import { type Address, type Hex, hexToBigInt } from "viem";
import {
  dayMove,
  launchDayOf,
  listingOf,
  moved,
  nextLaunchDay,
  packedRound,
  parseDryRun,
  roundSlot,
  writeRound,
} from "./dry-run.ts";
import { completeManifest, manifestProblems, parseManifest } from "./manifest.ts";
import { startRelay } from "./relay.ts";
import { completeJson, movedTo, synthetic } from "./testing.ts";

const at = (iso: string) => Date.parse(iso) / 1_000;

describe("the rehearsed launch day", () => {
  test("is the launch day until its eve is over, then the next full trading day", () => {
    const day = (iso: string) => nextLaunchDay(at(iso)).iso;
    expect(day("2026-12-23T02:00:00Z")).toBe("2026-12-28"); // the 24th closes early, the 25th is a holiday
    expect(day("2026-12-27T14:59:59Z")).toBe("2026-12-28");
    expect(day("2026-12-27T15:00:00Z")).toBe("2026-12-29");
    expect(day("2026-12-31T00:00:00Z")).toBe("2027-01-04");
    expect(() => day("2027-12-31T00:00:00Z")).toThrow("no full trading day left");
  });

  test("has a manifest without a problem, whatever day it is", () => {
    for (const iso of ["2026-12-28", "2026-12-29", "2027-01-04", "2027-03-30", "2027-07-01"]) {
      const m = parseManifest(movedTo(completeJson(), iso));
      expect(manifestProblems(m).filter((p) => !p.later)).toEqual([]);
      expect(completeManifest(m, "canary").launchDate).toBe(iso);
    }
    // After a trading day the listing waits for the bell of the eve, after a weekend for the feeds.
    const now = at("2026-12-27T14:59:00Z");
    expect(listingOf(launchDayOf("2026-12-30", now))).toEqual({
      ...{ at: at("2026-12-29T21:10:00Z"), afterBell: true },
    });
    expect(listingOf(launchDayOf("2026-12-28", now))).toEqual({
      ...{ at: at("2026-12-28T01:10:00Z"), afterBell: false },
    });
    expect(() => launchDayOf("2026-12-28", now + 60)).toThrow("is over");
    expect(() => launchDayOf("2027-01-02", now)).toThrow("is no trading day");
    const launch = movedTo(completeJson(), "2026-12-28");
    expect(launch.timelock.setupDate).toBe("2026-12-27");
    expect(launch.calendar.quarters).toEqual(["2026Q4", "2027Q1"]);
    expect(launch.signoffs.replay.windowEnd).toBe("2026-12-21");
    expect(calendar.sessionFor("2026-12-28")?.openTs).toBe(at("2026-12-28T14:30:00Z"));
  });
});

describe("a round that is written into a copy of a feed", () => {
  const [FEED, AGGREGATOR] = [synthetic(0x61), synthetic(0x62)] as [Address, Address];
  const PHASE = 1n << 64n;
  /** A feed whose aggregator keeps its rounds in the mapping at `slot`, and answers from there. */
  const chain = (slot: bigint, answer = 14_319_201_062n, follows = true) => {
    const index = roundSlot(2_788n, slot);
    const storage = new Map<Hex, Hex>([[index, packedRound(answer, 1_000n, 1_013n)]]);
    const first = storage.get(index) as Hex;
    const node = {
      client: {
        readContract: async ({ functionName }: { functionName: string }) => {
          if (functionName === "aggregator") return AGGREGATOR;
          const word = hexToBigInt(follows ? (storage.get(index) as Hex) : first);
          const [recorded, observed] = [word >> 224n, (word >> 192n) & 0xffffffffn];
          return [PHASE | 2_788n, BigInt.asIntN(192, word), observed, recorded, PHASE | 2_788n];
        },
        getStorageAt: async ({ slot: key }: { slot: Hex }) =>
          storage.get(key) ?? `0x${"0".repeat(64)}`,
      },
      test: {
        setStorageAt: async ({ index: key, value }: { index: Hex; value: Hex }) => {
          storage.set(key, value);
        },
      },
    };
    return { node: node as never, word: () => storage.get(index) };
  };

  test("keeps its price and its number, and gets the new time", async () => {
    for (const [slot, answer] of [
      [17n, 14_319_201_062n],
      [0n, 1n],
      [63n, -5n],
    ] as const) {
      const { node, word } = chain(slot, answer);
      await writeRound(node, FEED, 2_000_000n);
      expect(word()).toBe(packedRound(answer, 1_999_987n, 2_000_000n));
    }
  });

  test("can move its price, so that a market at the price of the listing does not end as a tie", async () => {
    const { node, word } = chain(17n, 20_000_000_000n);
    await writeRound(node, FEED, 2_000_000n, 150);
    expect(word()).toBe(packedRound(20_300_000_000n, 1_999_987n, 2_000_000n));
    expect(moved(20_000_000_000n, 0)).toBe(20_000_000_000n);
    // The launch's template, the larger one, and both together: three tie bands from every strike and edge.
    expect(dayMove({ strikeBps: [0], edgeBps: [] }, 50)).toBe(150);
    expect(dayMove({ strikeBps: [-150, 150], edgeBps: [-150, 150] }, 50)).toBe(0);
    expect(dayMove({ strikeBps: [-150, 0, 150], edgeBps: [] }, 50)).toBe(300);
    expect(dayMove({ strikeBps: [], edgeBps: [-100, 100] }, 25)).toBe(0);
  });

  test("is an error where the round cannot be found, or the feed does not follow", async () => {
    await expect(writeRound(chain(64n).node, FEED, 2_000n)).rejects.toThrow("is not where");
    await expect(writeRound(chain(17n, 5n, false).node, FEED, 2_000n)).rejects.toThrow(
      "does not answer with the round",
    );
  });
});

describe("the RPC behind a rehearsal", () => {
  type Reply = (method: string) => { status?: number; error?: object; result?: unknown };
  const servers: { stop: (now: boolean) => unknown }[] = [];
  const rpc = (reply: Reply) => {
    const seen: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const { id, method } = (await request.json()) as { id: number; method: string };
        seen.push(method);
        const { status = 200, ...body } = reply(method);
        return Response.json({ jsonrpc: "2.0", id, ...body }, { status });
      },
    });
    servers.push(server);
    return { url: `http://127.0.0.1:${server.port}`, seen };
  };
  afterAll(() => servers.map((server) => server.stop(true)));
  const ask = async (url: string, method: string) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 7, method, params: [] });
    return (await fetch(url, { method: "POST", body })).json();
  };
  const pruned = { error: { code: -32_000, message: "missing trie node" } };

  test("asks the archive only for state that the public node has dropped, and up to a limit", async () => {
    const open = rpc((method) => (method === "eth_getCode" ? pruned : { result: "public" }));
    const old = rpc(() => ({ result: "archive" }));
    const relay = startRelay({ upstream: open.url, archive: old.url, limit: 2, pauseMs: 1 });
    expect(await ask(relay.url, "eth_getStorageAt")).toMatchObject({ id: 7, result: "public" });
    expect(old.seen).toEqual([]);
    for (let i = 0; i < 2; i++)
      expect(await ask(relay.url, "eth_getCode")).toMatchObject({ result: "archive" });
    expect(await ask(relay.url, "eth_getCode")).toMatchObject(pruned);
    expect(old.seen).toHaveLength(2);
    expect([relay.archived(), relay.total()]).toEqual([2, 4]);
    relay.stop();
  });

  test("tries again when the node is busy, and never passes on a transaction", async () => {
    let calls = 0;
    const busy = rpc(() => (++calls < 3 ? { status: 429 } : { result: "0x1" }));
    const relay = startRelay({ upstream: busy.url, limit: 0, pauseMs: 1 });
    expect(await ask(relay.url, "eth_blockNumber")).toMatchObject({ result: "0x1" });
    for (const method of ["eth_sendRawTransaction", "eth_sendTransaction", "eth_sign", "admin_x"])
      expect(await ask(relay.url, method)).toMatchObject({ error: { code: -32_000 } });
    expect(busy.seen).toEqual(Array(3).fill("eth_blockNumber"));
    relay.stop();
    // A second node takes over at once, and the first is asked again for the next call.
    const down = rpc(() => ({ status: 429 }));
    const other = rpc(() => ({ result: "0x2" }));
    const two = startRelay({ upstream: down.url, spare: other.url, limit: 0, pauseMs: 60_000 });
    expect(await ask(two.url, "eth_blockNumber")).toMatchObject({ result: "0x2" });
    expect([down.seen.length, other.seen.length]).toEqual([1, 1]);
    two.stop();
    const gone = startRelay({ upstream: "http://127.0.0.1:1", limit: 0, pauseMs: 1 });
    const { error } = (await ask(gone.url, "eth_blockNumber")) as { error: { message: string } };
    expect(error.message).toBe("the RPC gave no answer to eth_blockNumber");
    gone.stop();
  });
});

test("the rehearsal's command line", () => {
  expect(parseDryRun([])).toEqual({});
  const all = ["--manifest", "m.json", "--stop-after", "11", "--archive-limit", "500"];
  expect(parseDryRun([...all, "--port", "18700"])).toEqual({
    ...{ manifest: "m.json", stopAfter: 11, archiveLimit: 500, port: 18_700 },
  });
  for (const finalDelay of ["with-opening", "later"] as const)
    expect(parseDryRun(["--final-delay", finalDelay])).toEqual({ finalDelay });
  expect(parseDryRun(["--final-delay", "never"])).toContain("usage");
  expect(parseDryRun(["--stocks", "NVDA,TSLA"])).toEqual({ stocks: ["NVDA", "TSLA"] });
  expect(parseDryRun(["--stocks", "NVDA TSLA"])).toContain("usage");
  expect(parseDryRun(["--day", "2026-12-30"])).toEqual({ day: "2026-12-30" });
  expect(parseDryRun(["--day", "Wednesday"])).toContain("usage");
  expect(parseDryRun(["--limit", "25"])).toEqual({ limit: 25 });
  expect(parseDryRun(["--limit", "0"])).toContain("usage");
  for (const wrong of [["--stop-after", "0"], ["--stop-after", "12"], ["--manifest"], ["--x", "1"]])
    expect(parseDryRun(wrong)).toContain("usage");
});
