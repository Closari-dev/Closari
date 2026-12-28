// The site shows staking only for our own contract: somebody else's at the reserved address stays "not open".
import { expect, test } from "bun:test";
import { chain } from "@closari/core";
import type { PublicClient } from "viem";
import { discover } from "../../src/live/chain/discover.ts";

const at = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as const;
const reader = (staking: string) =>
  ({
    getCode: async () => "0x6001",
    readContract: async ({ functionName }: { functionName: string }) =>
      ({ staking, token: at(8) })[functionName] ?? at(3),
  }) as unknown as PublicClient;

test("a contract that is not ours at Base's reserved address is not staking", async () => {
  expect((await discover(reader(chain.STAKING.address), at(9))).clsr).toBeNull();
  expect((await discover(reader(at(7)), at(9))).clsr).toBe(at(8));
});
