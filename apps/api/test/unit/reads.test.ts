import { describe, expect, test } from "bun:test";
import type { Address, PublicClient } from "viem";
import { HttpRequestError } from "viem";
import {
  HEAD_MS,
  Pace,
  QUEUE_MAX,
  READS_PER_REQUEST,
  SharedReads,
  STALE_MS,
} from "../../src/reads.ts";

const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const call = (n: number, args: unknown[] = []) => ({
  address: A(n),
  abi: [],
  functionName: "f",
  args,
});
const failed = (status: number) => () =>
  new HttpRequestError({ url: "https://rpc.example/k3y", status });
type Q = { contracts: { address: Address; args: unknown[] }[]; blockNumber: bigint };

function setup(perSecond = 1_000) {
  let ms = 1_000_000;
  let block = 100n;
  const requests: { block: bigint; reads: number }[] = [];
  const state = { heads: 0, fail: null as (() => unknown) | null };
  const client = {
    getBlock: async () => {
      state.heads += 1;
      if (state.fail) throw state.fail();
      return { number: block, timestamp: block * 10n };
    },
    readContract: async (q: { address: Address; args: unknown[]; blockNumber: bigint }) => {
      requests.push({ block: q.blockNumber, reads: 1 });
      if (state.fail) throw state.fail();
      return `${q.address}:${q.args}:${q.blockNumber}`;
    },
    multicall: async (q: Q) => {
      requests.push({ block: q.blockNumber, reads: q.contracts.length });
      if (state.fail) return q.contracts.map(() => ({ status: "failure", error: state.fail?.() }));
      return q.contracts.map((c) => ({
        status: "success",
        result: `${c.address}:${c.args}:${q.blockNumber}`,
      }));
    },
  } as unknown as PublicClient;
  return {
    reads: new SharedReads(client, new Pace(perSecond), () => ms),
    requests,
    state,
    later: (n: number) => {
      ms += n;
    },
    mine: () => {
      block += 1n;
    },
  };
}

describe("reads of the chain shared by every visitor", () => {
  test("two hundred visitors with one question cost one read, and different ones share a request", async () => {
    const k = setup();
    const same = Array.from({ length: 200 }, () => k.reads.read(call(1), 100n));
    const other = Array.from({ length: 10 }, (_, i) => k.reads.read(call(2, [i]), 100n));
    expect(new Set(await Promise.all(same))).toEqual(new Set([`${A(1)}::100`]));
    expect((await Promise.all(other))[9]).toBe(`${A(2)}:9:100`);
    expect(k.requests).toEqual([{ block: 100n, reads: 11 }]);
    await k.reads.read(call(1), 100n); // later, at the same block
    expect(k.requests).toHaveLength(1);
    await k.reads.read(call(1), 101n);
    expect(k.requests).toHaveLength(2);
  });

  test("one head for everybody for half a second", async () => {
    const k = setup();
    const many = await Promise.all(Array.from({ length: 100 }, () => k.reads.head()));
    expect([k.state.heads, new Set(many).size]).toEqual([1, 1]);
    k.mine();
    k.later(HEAD_MS);
    expect((await k.reads.head()).number).toBe(100n);
    k.later(1);
    expect((await k.reads.head()).number).toBe(101n);
  });

  test("never more requests a second than the ceiling: under load they carry more", async () => {
    const perSecond = 20;
    const k = setup(perSecond);
    const start = performance.now();
    const all: Promise<unknown>[] = [];
    for (let i = 0; i < 300; i++) {
      all.push(k.reads.read(call(i), BigInt(100 + (i % 2))));
      if (i % 10 === 0) await Bun.sleep(1);
    }
    await Promise.all(all);
    const seconds = (performance.now() - start) / 1_000;
    expect(k.requests.length).toBeLessThanOrEqual(Math.ceil(seconds * perSecond) + 1);
    expect(k.requests.reduce((n, r) => n + r.reads, 0)).toBe(300);
    for (const r of k.requests) expect(r.reads).toBeLessThanOrEqual(READS_PER_REQUEST);
  });

  test("more than the ceiling can carry is refused at once and does not pile up", async () => {
    const k = setup(1);
    const all = Array.from({ length: QUEUE_MAX + 50 }, (_, i) => k.reads.read(call(i), 100n));
    for (const p of all) p.catch(() => {});
    const late = await Promise.allSettled(all.slice(QUEUE_MAX));
    expect(late.every((r) => r.status === "rejected" && r.reason.code === "UPSTREAM_RPC")).toBe(
      true,
    );
  });

  test("an RPC that refuses: the last head goes on for ten seconds, and is asked for once a second", async () => {
    const k = setup();
    await k.reads.head();
    k.state.fail = failed(500);
    k.later(HEAD_MS + 1);
    for (let i = 0; i < 5; i++) expect((await k.reads.head()).number).toBe(100n);
    expect(k.state.heads).toBe(2);
    k.later(STALE_MS);
    await expect(k.reads.head()).rejects.toThrow();
    k.state.fail = null;
    k.later(1_001);
    expect((await k.reads.head()).number).toBe(100n);
  });

  test("the pace learns: a burst of refusals halves it once, down to two a second, and quiet gives it back", async () => {
    let ms = 0;
    const pace = new Pace(10, 3_000, () => ms);
    for (let i = 0; i < 5; i++) pace.refused();
    expect(pace.perSecond).toBe(5);
    for (const want of [2.5, 2, 2]) {
      ms += 2_000;
      pace.refused();
      expect(pace.perSecond).toBe(want);
    }
    const seen: number[] = [];
    for (let i = 0; i < 10; i++) {
      ms += 15_000;
      await pace.turn();
      seen.push(pace.perSecond);
    }
    expect(seen).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 10, 10]);
  });

  test("after a 429 nothing is sent for a second", async () => {
    const k = setup();
    k.state.fail = failed(429);
    const p = Promise.allSettled([k.reads.read(call(1), 100n), k.reads.read(call(2), 100n)]);
    await Bun.sleep(100);
    k.state.fail = null;
    expect(k.requests).toHaveLength(1);
    expect((await p).map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(k.requests).toHaveLength(2);
  });

  test("a request that fails is sent once more; then all who waited hear of it, and the next one asks anew", async () => {
    const k = setup();
    k.state.fail = failed(503);
    const two = [k.reads.read(call(1), 100n), k.reads.read(call(2), 100n)];
    expect((await Promise.allSettled(two)).map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(k.requests).toHaveLength(2);
    k.state.fail = null;
    const again = [k.reads.read(call(1), 100n), k.reads.read(call(2), 100n)];
    expect((await Promise.all(again))[0]).toBe(`${A(1)}::100`);
  });

  test("the answers of old blocks are forgotten", async () => {
    const k = setup();
    for (let b = 1n; b <= 30n; b++)
      await Promise.all([k.reads.read(call(1), b), k.reads.read(call(2), b)]);
    expect(k.reads.kept).toBeLessThanOrEqual(4);
  });
});
