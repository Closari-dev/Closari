import { describe, expect, test } from "bun:test";
import type { Address, PublicClient } from "viem";
import { connect, discoverAll, readPermit2 } from "../src/chain.ts";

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
      // Once, for the comparison of the two.
      expect(asked).toBe(1);
    } finally {
      primary.stop(true);
      second.stop(true);
    }
  });
});
