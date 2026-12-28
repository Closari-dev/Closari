import { describe, expect, test } from "bun:test";
import { chain } from "@closari/core";
import type { Address, PublicClient } from "viem";
import { connect, discoverAll, readPermit2, stakingStatus } from "../src/chain.ts";

const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;

describe("discoverAll", () => {
  test("reads the factory's contracts, then staking, USDC and CLSR", async () => {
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
      getCode: async () => "0x60",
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

  describe("the staking contract, which mainnet has only once $CLSR exists", () => {
    const client = (code: () => Promise<string | undefined>, token = async () => a(9)) => {
      const asked: string[] = [];
      const c = {
        getCode: async (q: { address: Address }) => {
          asked.push(q.address);
          return code();
        },
        readContract: (p: { functionName: string }) =>
          p.functionName === "token" ? token() : Promise.resolve(a(7)),
      } as unknown as PublicClient;
      return { c, asked };
    };
    test("no code: no CLSR, and its address is known all the same", async () => {
      // viem gives undefined for an empty address, a node "0x".
      for (const none of [undefined, "0x"]) {
        const { c, asked } = client(
          async () => none,
          () => expect.unreachable(),
        );
        expect(await discoverAll(c, a(99))).toMatchObject({ staking: a(7), clsr: null });
        expect(asked).toEqual([a(7)]);
      }
    });
    test("a failed read is an error and never an empty address", async () => {
      const down = client(async () => {
        throw new Error("no answer");
      });
      await expect(discoverAll(down.c, a(99))).rejects.toThrow("no answer");
      // A contract that stands there and does not answer is broken, not missing.
      const broken = client(
        async () => "0x60",
        async () => {
          throw new Error("execution reverted");
        },
      );
      await expect(discoverAll(broken.c, a(99))).rejects.toThrow("reverted");
    });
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

test("a contract that is not ours at Base's reserved address is no staking, and it is not asked anything", async () => {
  const asked: string[] = [];
  const client = {
    getCode: async () => "0x6001",
    readContract: async (q: { functionName: string }) => {
      asked.push(q.functionName);
      return q.functionName === "staking" ? chain.STAKING.address : a(3);
    },
  } as unknown as PublicClient;
  expect((await discoverAll(client, a(99))).clsr).toBeNull();
  expect(asked).not.toContain("token");
  expect(await stakingStatus(client, chain.STAKING.address)).toBe("strange");
  expect(await stakingStatus(client, a(7))).toBe("ours");
});
