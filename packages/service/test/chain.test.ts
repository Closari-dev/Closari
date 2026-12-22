import { describe, expect, test } from "bun:test";
import {
  type Address,
  createPublicClient,
  custom,
  fallback,
  HttpRequestError,
  type PublicClient,
  RpcRequestError,
} from "viem";
import { connect, discoverAll, guard, RPC_REST_MS, readPermit2 } from "../src/chain.ts";

const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;

describe("discoverAll", () => {
  test("reads the factory's contracts, then staking, USDG and CLSR", async () => {
    const answers: Record<string, Address> = {
      calendar: a(1),
      allowList: a(2),
      pool: a(3),
      oracle: a(4),
      router: a(5),
      staking: a(7),
      USDG: a(8),
      token: a(9),
      PERMIT2: a(10),
    };
    const client = {
      readContract: async (p: { functionName: string }) => answers[p.functionName],
    } as unknown as PublicClient;
    const c = await discoverAll(client, a(99));
    expect(c).toEqual({
      factory: a(99),
      calendar: a(1),
      allowList: a(2),
      pool: a(3),
      oracle: a(4),
      router: a(5),
      staking: a(7),
      usdg: a(8),
      clsr: a(9),
    });
    expect("pyth" in c).toBe(false);
    expect(await readPermit2(client, a(20))).toBe(a(10));
  });
});

describe("guard", () => {
  const url = "https://rpc.example";
  function setup(fail: () => Error | undefined) {
    let now = 0;
    const asked = { primary: 0, second: 0 };
    const rpc = (name: "primary" | "second", e: () => Error | undefined) =>
      custom(
        {
          request: async () => {
            asked[name]++;
            const x = e();
            if (x) throw x;
            return "0x1";
          },
        },
        { retryCount: 0 },
      );
    const primary = guard(rpc("primary", fail), RPC_REST_MS, () => now);
    const second = guard(
      rpc("second", () => undefined),
      0,
    );
    const client = createPublicClient({
      transport: fallback([primary.transport, second.transport], { retryCount: 0 }),
    });
    return {
      asked,
      primary,
      second,
      ask: () => client.getChainId(),
      later: (ms: number) => {
        now += ms;
      },
    };
  }

  test("an RPC that did not answer is left alone for a while; the second one answers meanwhile", async () => {
    let down = true;
    const k = setup(() => (down ? new HttpRequestError({ url, status: 503 }) : undefined));
    for (let i = 0; i < 5; i++) expect(await k.ask()).toBe(1);
    expect(k.asked).toEqual({ primary: 1, second: 5 });
    down = false;
    k.later(RPC_REST_MS);
    await k.ask();
    await k.ask();
    expect(k.asked).toEqual({ primary: 3, second: 5 });
  });

  test("an RPC that is wanted again is asked at once, although it failed a moment ago", async () => {
    let down = true;
    const k = setup(() => (down ? new HttpRequestError({ url, status: 503 }) : undefined));
    await k.ask();
    down = false;
    await k.ask();
    expect(k.asked).toEqual({ primary: 1, second: 2 });
    // It has just named the newest block, and the other one is behind.
    k.primary.avoid(false);
    k.second.avoid(true);
    await k.ask();
    expect(k.asked).toEqual({ primary: 2, second: 2 });
  });

  test("an RPC that is avoided is not asked at all, even when the other one fails", async () => {
    const k = setup(() => undefined);
    k.primary.avoid(true);
    await k.ask();
    expect(k.asked).toEqual({ primary: 0, second: 1 });
    k.second.avoid(true);
    await expect(k.ask()).rejects.toThrow("behind the other one");
    k.primary.avoid(false);
    await k.ask();
    expect(k.asked).toEqual({ primary: 1, second: 1 });
  });

  test("an answer with an error in it, or a refused size, is no reason to leave it alone", async () => {
    for (const e of [
      new RpcRequestError({ body: {}, url, error: { code: -32000, message: "header not found" } }),
      new HttpRequestError({ url, status: 413 }),
    ]) {
      const k = setup(() => e);
      for (let i = 0; i < 3; i++) await k.ask();
      expect(k.asked.primary).toBe(3);
    }
  });
});

describe("connect", () => {
  test("with two RPCs, one request to a dead primary is enough to go to the second one", async () => {
    let asked = 0;
    const primary = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        asked++;
        return new Response("down", { status: 503 });
      },
    });
    const second = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const body = (await req.json()) as { id: number } | { id: number }[];
        const answer = ({ id }: { id: number }) => ({ jsonrpc: "2.0", id, result: "0x7a69" });
        return Response.json(Array.isArray(body) ? body.map(answer) : answer(body));
      },
    });
    try {
      const c = await connect({
        rpcUrl: `http://127.0.0.1:${primary.port}`,
        rpcUrl2: `http://127.0.0.1:${second.port}`,
        privateKey: `0x${"11".repeat(32)}`,
        rpcBatchSize: 10,
      });
      expect(c.chainId).toBe(31337);
      // One for the comparison of the two, one for the client.
      expect(asked).toBe(2);
    } finally {
      primary.stop(true);
      second.stop(true);
    }
  });
});
