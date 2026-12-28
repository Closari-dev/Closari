// The turns of what the API asks its node and cannot share: the visitors' requests, and its own ahead of them.
import { afterAll, describe, expect, test } from "bun:test";
import { contractAt, fakeRpc } from "@closari/service/testing";
import { http } from "viem";
import { foundry } from "viem/chains";
import { toApiError } from "../../src/errors.ts";
import { Lane, ownClientOf, Pace, paceReads, readsOf } from "../../src/reads.ts";

const rpc = fakeRpc();
afterAll(() => rpc.stop());

describe("the lane", () => {
  test("the API's own request goes ahead of the visitors who wait, and they take turns after it", async () => {
    const lane = new Lane(new Pace(100));
    const order: string[] = [];
    const ask = (whose: "visitor" | "own", name: string) =>
      lane.turn(whose).then(() => void order.push(name));
    const all = ["v1", "v2", "v3", "v4"].map((n) => ask("visitor", n));
    all.push(ask("own", "o1"), ask("own", "o2"), ask("own", "o3"));
    await Promise.all(all);
    expect(order).toEqual(["o1", "v1", "o2", "v2", "o3", "v3", "v4"]);
  });

  test("more visitors than can have their turn in time are refused at once; the API's own requests never are", async () => {
    const lane = new Lane(new Pace(20), 500);
    const visitors = Array.from({ length: 200 }, () => lane.turn("visitor"));
    const start = performance.now();
    const own = Array.from({ length: 4 }, () => lane.turn("own"));
    const done = Promise.allSettled(visitors);
    await Promise.all(own);
    // Four of its own and as many visitors between them, 20 a second.
    expect(performance.now() - start).toBeLessThan(900);
    const served = (await done).filter((r) => r.status === "fulfilled").length;
    expect(served).toBeGreaterThan(0);
    expect(served).toBeLessThanOrEqual(10);
    // The next one finds the lane free again.
    await lane.turn("visitor");
  });
});

test("a pace that gives no turn for a moment does not end the lane: whoever waits is served after it", async () => {
  let refusals = 3;
  const pace = new Pace(100);
  const turn = pace.turn.bind(pace);
  pace.turn = () => (refusals-- > 0 ? Promise.reject(new Error("no turn")) : turn());
  const lane = new Lane(pace, 2_000);
  await Promise.all([lane.turn("own"), lane.turn("visitor")]);
  await lane.turn("visitor");
  // One that never gives a turn: the visitor hears of it.
  pace.turn = () => Promise.reject(new Error("no turn"));
  const late = new Lane(pace, 200);
  await expect(late.turn("visitor")).rejects.toThrow();
});

test("a clock that is set back stops nobody", async () => {
  const real = Date.now;
  const pace = new Pace(50);
  await pace.turn();
  try {
    Date.now = () => real() - 3_600_000;
    await pace.turn();
    await new Lane(pace).turn("visitor");
  } finally {
    Date.now = real;
  }
});

describe("the API's client", () => {
  const address = contractAt(7);
  test("keeps the number of requests a second, and its own do not wait behind two hundred visitors", async () => {
    const at: number[] = [];
    const node = http(rpc.url, {
      onFetchRequest: () => void at.push(performance.now()),
    });
    const client = paceReads(node, foundry, 20);
    const own = ownClientOf(client);
    expect(own).not.toBe(client);
    const visitors = Array.from({ length: 200 }, () => client.getCode({ address }));
    const done = Promise.allSettled(visitors);
    const start = performance.now();
    await own.getTransactionCount({ address });
    expect(performance.now() - start).toBeLessThan(1_000);
    const lost = (await done).flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
    // An overload is the node's refusal to the visitor, and no answer.
    expect(new Set(lost.map((e) => toApiError(e).code))).toEqual(new Set(["UPSTREAM_RPC"]));
    const seconds = ((at.at(-1) as number) - (at[0] as number)) / 1_000;
    expect(at.length).toBeLessThanOrEqual(Math.ceil(seconds * 10) + 2);
  }, 20_000);

  test("asks again when the answer did not come, in its turn, and hands on what the node says", async () => {
    let n = 0;
    const node = http(rpc.url, {
      fetchFn: (async (url: string, init: RequestInit) =>
        ++n % 2
          ? new Response("busy", { status: 503 })
          : fetch(url, init)) as unknown as typeof fetch,
    });
    const client = paceReads(node, foundry, 100);
    expect(await client.getChainId()).toBe(rpc.chainId);
    expect(n).toBe(2);
    rpc.broken = true;
    n = 1;
    await expect(client.getChainId()).rejects.toThrow();
    rpc.broken = false;
  });

  test("a client that was not made here stands for both", () => {
    const client = paceReads(http(rpc.url), foundry, 20);
    const other = { ...client };
    expect(ownClientOf(other)).toBe(other);
    expect(readsOf(client)).toBe(readsOf(client));
  });
});
