import { describe, expect, test } from "bun:test";
import { reserveAlertBps } from "@closari/service";
import {
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  HttpRequestError,
  type PublicClient,
} from "viem";
import { poolReserve, secondaryDown, voidLossStop } from "../../src/monitor/checks.ts";
import { rpcFeedChain, rpcMonitorChain } from "../../src/monitor/data.ts";
import { A, CONTRACTS } from "../support/index.ts";

describe("monitor reads", () => {
  test("every pool and market read is pinned to the given block", async () => {
    const calls: { functionName: string; blockNumber?: bigint }[] = [];
    const client = {
      readContract: async (a: { functionName: string; blockNumber?: bigint }) => {
        calls.push(a);
        if (a.functionName === "limits") return [500, 2_000, 25];
        return a.functionName === "state" ? 0 : 1n;
      },
    } as unknown as PublicClient;
    const c = rpcMonitorChain(client, CONTRACTS);
    expect((await c.pool(7n)).maxReservedBps).toBe(2_000);
    await c.markets([A(1), A(2)], 9n);
    expect(calls.length).toBe(8 + 2 * 6);
    expect(calls.slice(0, 8).every((x) => x.blockNumber === 7n)).toBe(true);
    expect(calls.slice(8).every((x) => x.blockNumber === 9n)).toBe(true);
    calls.length = 0;
    expect(await c.steps?.(A(3), 11n)).toEqual({
      uiMultiplier: 1n,
      newUIMultiplier: 1n,
      effectiveAt: 1n,
    });
    expect(calls.map((x) => x.blockNumber)).toEqual([11n, 11n, 11n]);
    await c.oraclePaused?.(A(3), 12n);
    expect(calls.at(-1)).toMatchObject({ functionName: "oraclePaused", blockNumber: 12n });
  });
});

describe("feed reads (spec §11.6)", () => {
  const client = (answer: (c: { functionName: string; args?: bigint[] }) => unknown) =>
    ({
      readContract: async (c: { functionName: string; args?: bigint[] }) => {
        const v = answer(c);
        if (v instanceof Error) throw v;
        return v;
      },
    }) as unknown as PublicClient;
  const id = (n: bigint) => (1n << 64n) | n;
  test("a revert or empty data is null; a transport error, a 429 or a timeout is thrown", async () => {
    const rev = new ContractFunctionRevertedError({
      abi: [],
      functionName: "x",
      message: "execution reverted",
    });
    const f = rpcFeedChain(client(() => rev));
    expect(await f.latest(A(1))).toBeNull();
    expect(await f.accessController(A(1))).toBeNull();
    const zero = rpcFeedChain(
      client(() => new ContractFunctionZeroDataError({ functionName: "x" })),
    );
    expect(await zero.accessController(A(1))).toBeNull();
    for (const e of [
      new HttpRequestError({ url: "https://rpc.example/key", status: 429 }),
      new Error("The request took too long to respond."),
    ]) {
      const down = rpcFeedChain(client(() => e));
      await expect(down.latest(A(1))).rejects.toThrow();
      await expect(down.accessController(A(1))).rejects.toThrow();
      await expect(down.answersSince(A(1), 0, 10)).rejects.toThrow();
    }
  });
  test("answersSince walks the current phase back to the window start, oldest to newest", async () => {
    const rounds = new Map([
      [id(5n), [id(5n), 105n, 0n, 1_050n, id(5n)]],
      [id(4n), [id(4n), 104n, 0n, 1_040n, id(4n)]],
      [id(3n), [id(3n), 103n, 0n, 990n, id(3n)]],
    ]);
    const f = rpcFeedChain(
      client((c) =>
        c.functionName === "latestRoundData"
          ? rounds.get(id(5n))
          : (rounds.get(c.args?.[0] ?? 0n) ?? [c.args?.[0] ?? 0n, 0n, 0n, 0n, 0n]),
      ),
    );
    expect(await f.answersSince(A(1), 1_000, 10)).toEqual([104n, 105n]);
    expect(await f.answersSince(A(1), 0, 2)).toEqual([104n, 105n]);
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
    // The launch: six markets of 2 USDC and a limit of 20%. A pool of 100 is fine, and one below 72 wants a deposit.
    const day = (navInstant: bigint) =>
      poolReserve({ reserved: 12_000_000n, navInstant }, reserveAlertBps(undefined, 2_000));
    expect([day(100_000_000n), day(72_000_000n)]).toEqual([null, null]);
    expect(day(71_900_000n)?.key).toBe("poolReserve");
  });

  test("an unanswered second RPC is its own warn", () => {
    expect(secondaryDown(true)?.key).toBe("secondaryRpcDown");
    expect(secondaryDown(false)).toBeNull();
  });
});
