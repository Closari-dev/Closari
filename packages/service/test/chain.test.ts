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
import { discoverAll, RPC_REST_MS, readPermit2, restAfterFailure } from "../src/chain.ts";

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

describe("restAfterFailure", () => {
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
    const client = createPublicClient({
      transport: fallback(
        [restAfterFailure(rpc("primary", fail), () => now), rpc("second", () => undefined)],
        { retryCount: 0 },
      ),
    });
    return {
      asked,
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
