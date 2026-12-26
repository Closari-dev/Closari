import { describe, expect, test } from "bun:test";
import { probeArchive } from "@closari/service";
import { BaseError, HttpRequestError, type PublicClient } from "viem";
import { decideArchive, StartupError } from "../../src/indexer.ts";
import { outOfRange } from "../support/index.ts";

/** A client that answers every balance read with `balance()`, recording the block it was asked at. */
const client = (balance: () => unknown, asked: (bigint | undefined)[] = [], head = 20_000n) =>
  ({
    getBlockNumber: async () => head,
    getBalance: async (a: { blockNumber?: bigint }) => {
      asked.push(a.blockNumber);
      const v = balance();
      if (v instanceof Error) throw v;
      return v;
    },
  }) as unknown as PublicClient;

describe("probeArchive", () => {
  test("it asks for state at the start block, the oldest the indexer needs, and never below block 1", async () => {
    const asked: (bigint | undefined)[] = [];
    for (const start of [12_345n, 1n, 0n])
      expect(
        await probeArchive(
          client(() => 0n, asked),
          start,
        ),
      ).toBe(true);
    expect(asked).toEqual([12_345n, 1n, 1n]);
  });

  test("a start block that is still young says nothing about old state: a block of a day ago is asked for", async () => {
    const asked: (bigint | undefined)[] = [];
    await probeArchive(
      client(() => 0n, asked, 2_000_000n),
      1_999_000n,
    );
    await probeArchive(
      client(() => 0n, asked, 2_000_000n),
      900_000n,
    );
    expect(asked).toEqual([1_500_000n, 900_000n]);
  });

  test("old state served: true; pruned state: false; anything else is thrown", async () => {
    const probe = (answer: unknown) =>
      probeArchive(
        client(() => answer),
        10n,
      );
    expect(await probe(0n)).toBe(true);
    expect(
      await probe(new BaseError("missing trie node 0xab (path ) state is not available")),
    ).toBe(false);
    expect(await probe(outOfRange(4_500, 10))).toBe(false);
    // The node has not reached the start block: that says nothing about old state.
    await expect(probe(outOfRange(5, 10))).rejects.toThrow("requested was 10");
    await expect(
      probe(new HttpRequestError({ url: "https://rpc.example/k", status: 429 })),
    ).rejects.toThrow(HttpRequestError);
    await expect(probe(new Error("timeout"))).rejects.toThrow("timeout");
  });
});

describe("decideArchive", () => {
  const logs: [string, string, Record<string, unknown> | undefined][] = [];
  const log = (level: string, msg: string, f?: Record<string, unknown>) => {
    logs.push([level, msg, f]);
  };
  const never = async (): Promise<boolean> => {
    throw new Error("the probe must not run");
  };

  test("RPC_ARCHIVE overrides the probe, either way, and the decision is logged", async () => {
    for (const v of [true, false]) {
      logs.length = 0;
      expect(await decideArchive({ override: v, chainId: 8453, probe: never, log })).toBe(v);
      expect(logs).toEqual([
        ["info", "archive RPC decided", { archive: v, source: "RPC_ARCHIVE" }],
      ]);
    }
  });

  test("a probe that answers 'not archive' refuses to start on 8453 unless RPC_ARCHIVE=false; elsewhere it is used", async () => {
    const pruned = async () => false;
    logs.length = 0;
    const refused = decideArchive({ override: undefined, chainId: 8453, probe: pruned, log });
    await expect(refused).rejects.toThrow(StartupError);
    await expect(refused).rejects.toThrow(/RPC_ARCHIVE=false/);
    await expect(refused).rejects.not.toThrow(/https?:/);
    // The refusal is logged as such, never as a decision.
    expect(logs.map(([level, msg]) => [level, msg])).toEqual([["error", "archive RPC refused"]]);
    expect(JSON.stringify(logs)).toContain("RPC_ARCHIVE=false");
    expect(await decideArchive({ override: false, chainId: 8453, probe: never, log })).toBe(false);
    expect(
      await decideArchive({ override: undefined, chainId: 8453, probe: async () => true, log }),
    ).toBe(true);
    logs.length = 0;
    expect(await decideArchive({ override: undefined, chainId: 31337, probe: pruned, log })).toBe(
      false,
    );
    expect(logs).toEqual([
      ["info", "archive RPC decided", { archive: false, source: "probe", attempt: 1 }],
    ]);
  });

  test("a transient probe error is retried; the answer is logged with its source", async () => {
    logs.length = 0;
    let n = 0;
    const probe = async () => {
      n += 1;
      if (n < 3) throw new Error("socket hang up");
      return true;
    };
    expect(
      await decideArchive({ override: undefined, chainId: 8453, probe, log, delayMs: 0 }),
    ).toBe(true);
    expect(n).toBe(3);
    expect(logs.at(-1)).toEqual([
      "info",
      "archive RPC decided",
      { archive: true, source: "probe", attempt: 3 },
    ]);
  });

  test("a probe that cannot decide refuses to start on 8453, and falls back to false elsewhere with a warning", async () => {
    const down = async (): Promise<boolean> => {
      throw new HttpRequestError({ url: "https://rpc.example/secret", status: 503 });
    };
    const refused = decideArchive({
      override: undefined,
      chainId: 8453,
      probe: down,
      log,
      attempts: 2,
      delayMs: 0,
    });
    await expect(refused).rejects.toThrow(StartupError);
    await expect(refused).rejects.toThrow(/RPC_ARCHIVE/);
    await expect(refused).rejects.not.toThrow(/secret/);
    logs.length = 0;
    expect(
      await decideArchive({
        override: undefined,
        chainId: 31337,
        probe: down,
        log,
        attempts: 2,
        delayMs: 0,
      }),
    ).toBe(false);
    expect(logs.at(-1)?.[0]).toBe("warn");
    expect(logs.at(-1)?.[2]).toMatchObject({ archive: false, source: "fallback" });
  });
});
