import { describe, expect, test } from "bun:test";
import type { PublicClient } from "viem";
import { poolReserve, secondaryDown, voidLossStop } from "../../src/monitor/checks.ts";
import { rpcMonitorChain } from "../../src/monitor/data.ts";
import { A, CONTRACTS } from "../support/index.ts";

describe("monitor reads", () => {
  test("every pool and market read is pinned to the given block", async () => {
    const calls: { functionName: string; blockNumber?: bigint }[] = [];
    const client = {
      readContract: async (a: { functionName: string; blockNumber?: bigint }) => {
        calls.push(a);
        return a.functionName === "state" ? 0 : 1n;
      },
    } as unknown as PublicClient;
    const c = rpcMonitorChain(client, CONTRACTS);
    await c.pool(7n);
    await c.markets([A(1), A(2)], 9n);
    expect(calls.length).toBe(7 + 2 * 6);
    expect(calls.slice(0, 7).every((x) => x.blockNumber === 7n)).toBe(true);
    expect(calls.slice(7).every((x) => x.blockNumber === 9n)).toBe(true);
  });
});

describe("monitor rules (review fixes)", () => {
  test("the void-loss stop looks at the last 5 trading days and clears when they are clean", () => {
    const v = (dayId: number, budget: bigint, returned: bigint) => ({ dayId, budget, returned });
    const bad = [v(1, 100n, 0n), v(2, 0n, 0n), v(3, 0n, 0n), v(4, 0n, 0n), v(5, 0n, 0n)];
    expect(voidLossStop(bad)?.key).toBe("voidLossStop");
    expect(voidLossStop([...bad, v(6, 100n, 100n)])).toBeNull(); // day 1 left the window
  });

  test("a zero NAV with reserved capital alerts; nothing reserved does not", () => {
    expect(poolReserve({ reserved: 1n, navInstant: 0n }, 3_500)?.key).toBe("poolReserve");
    expect(poolReserve({ reserved: 0n, navInstant: 0n }, 3_500)).toBeNull();
  });

  test("an unanswered second RPC is its own warn", () => {
    expect(secondaryDown(true)?.key).toBe("secondaryRpcDown");
    expect(secondaryDown(false)).toBeNull();
  });
});
