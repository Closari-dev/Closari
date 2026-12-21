import { describe, expect, test } from "bun:test";
import type { Address, PublicClient } from "viem";
import { discoverAll, readPermit2 } from "../src/chain.ts";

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
