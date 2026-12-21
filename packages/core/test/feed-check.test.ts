import { describe, expect, test } from "bun:test";
import { type Address, ContractFunctionRevertedError } from "viem";
import {
  checkFeed,
  checkRounds,
  type FeedFacts,
  PROXY_ABI,
  readFacts,
} from "../scripts/feed-check.ts";

const FEED = "0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15" as Address;
const AGG = "0x00000000000000000000000000000000000a6600" as Address;
const ZERO = "0x0000000000000000000000000000000000000000" as Address;

const good = (over: Partial<FeedFacts> = {}): FeedFacts => ({
  decimals: 8,
  description: "RHNVDA / USD",
  accessController: ZERO,
  aggregator: AGG,
  aggregatorGated: true,
  answer: 18_812_000_000n,
  updatedAt: 1_795_000_000,
  ...over,
});

describe("D10 feed check", () => {
  test("a healthy launch feed passes; the dataset comparison is not measured without a closes file", () => {
    const r = checkFeed("NVDA", FEED, good());
    expect(r.problems).toEqual([]);
    expect(r.notMeasured).toHaveLength(1);
    expect(checkFeed("NVDA", FEED, good({ description: "Robinhood NVDA / USD" })).problems).toEqual(
      [],
    );
  });

  test("each failing fact is named", () => {
    expect(checkFeed("NVDA", FEED, good({ decimals: 18 })).problems[0]).toContain("decimals 18");
    expect(checkFeed("NVDA", FEED, good({ description: "RHTSLA / USD" })).problems[0]).toContain(
      "does not name NVDA",
    );
    expect(checkFeed("NVDA", FEED, good({ accessController: AGG })).problems[0]).toContain(
      "access controller",
    );
    expect(checkFeed("NVDA", FEED, good({ aggregatorGated: false })).problems[0]).toContain(
      "expected gated",
    );
    expect(checkFeed("NVDA", FEED, good({ answer: 0n })).problems[0]).toContain("not positive");
  });

  test("the answer must lie within a factor of 2 of the dataset's last close, inclusive", () => {
    const close = 10_000_000_000n;
    expect(checkFeed("NVDA", FEED, good({ answer: 20_000_000_000n }), close).problems).toEqual([]);
    expect(checkFeed("NVDA", FEED, good({ answer: 5_000_000_000n }), close).problems).toEqual([]);
    expect(checkFeed("NVDA", FEED, good({ answer: 20_000_000_001n }), close).problems[0]).toContain(
      "factor of 2",
    );
    expect(checkFeed("NVDA", FEED, good({ answer: 4_999_999_999n }), close).problems[0]).toContain(
      "factor of 2",
    );
    expect(checkFeed("NVDA", FEED, good(), close).notMeasured).toEqual([]);
  });

  test("readFacts reads the proxy and treats a reverting direct aggregator read as gated", async () => {
    const values: Record<string, unknown> = {
      decimals: 8,
      description: "RHNVDA / USD",
      accessController: ZERO,
      aggregator: AGG,
      latestRoundData: [7n, 18_812_000_000n, 1_795_000_000n, 1_795_000_012n, 7n],
    };
    const client = {
      readContract: async ({
        address,
        functionName,
      }: {
        address: Address;
        functionName: string;
      }) => {
        if (address === AGG)
          throw new ContractFunctionRevertedError({
            abi: PROXY_ABI,
            functionName,
            message: "No access",
          });
        return values[functionName];
      },
    } as unknown as Parameters<typeof readFacts>[0];
    const f = await readFacts(client, FEED);
    expect(f).toEqual(good({ updatedAt: 1_795_000_012 }));
    const open = {
      readContract: async ({ functionName }: { functionName: string }) => values[functionName],
    } as unknown as Parameters<typeof readFacts>[0];
    expect((await readFacts(open, FEED)).aggregatorGated).toBe(false);
  });

  test("a network failure on the aggregator read is not taken for gating", async () => {
    const client = {
      readContract: async ({
        address,
        functionName,
      }: {
        address: Address;
        functionName: string;
      }) => {
        if (address === AGG) throw new Error("fetch failed");
        return {
          decimals: 8,
          description: "x",
          accessController: ZERO,
          aggregator: AGG,
          latestRoundData: [1n, 1n, 1n, 1n, 1n],
        }[functionName];
      },
    } as unknown as Parameters<typeof readFacts>[0];
    await expect(readFacts(client, FEED)).rejects.toThrow("fetch failed");
  });
});

// A fake chain for checkRounds: block n is stamped T0 + floor(n / 4) (four blocks a second); rounds per phase as
// [answer, startedAt, updatedAt]; AnswerUpdated logs as { block, roundId, updatedAt }; unknown rounds of an old phase
// give zeros or revert.
const T0 = 1_795_000_000n;
const HEAD = 400_000n;
type FakeRound = [bigint, bigint, bigint];
const chain = (opts: {
  phases: Record<string, FakeRound[]>;
  logs: { block: bigint; roundId: bigint; updatedAt: bigint }[];
  unknown?: "zeros" | "revert";
  oldPhaseReverts?: boolean;
}) => {
  const latestPhase = BigInt(Math.max(...Object.keys(opts.phases).map(Number)));
  const rounds = opts.phases[latestPhase.toString()] ?? [];
  const round = (id: bigint) => {
    const p = id >> 64n;
    const r = id & ((1n << 64n) - 1n);
    const list = opts.phases[p.toString()];
    const row = list?.[Number(r) - 1];
    if (p < latestPhase && opts.oldPhaseReverts)
      throw new ContractFunctionRevertedError({ abi: PROXY_ABI, functionName: "getRoundData" });
    if (!row || r === 0n) {
      if (p < latestPhase && opts.unknown === "revert")
        throw new ContractFunctionRevertedError({ abi: PROXY_ABI, functionName: "getRoundData" });
      return [id, 0n, 0n, 0n, 0n] as const;
    }
    return [id, row[0], row[1], row[2], id] as const;
  };
  return {
    readContract: async ({
      functionName,
      args,
    }: {
      functionName: string;
      args?: readonly [bigint];
    }) => {
      if (functionName === "latestRoundData")
        return round((latestPhase << 64n) | BigInt(rounds.length));
      if (functionName === "getRoundData" && args) return round(args[0]);
      throw new Error(`unexpected ${functionName}`);
    },
    getBlock: async (a?: { blockNumber?: bigint }) => {
      const n = a?.blockNumber ?? HEAD;
      return { number: n, timestamp: T0 + n / 4n };
    },
    getLogs: async ({
      fromBlock,
      toBlock,
      args,
    }: {
      fromBlock: bigint;
      toBlock: bigint;
      args: { roundId: bigint };
    }) =>
      opts.logs
        .filter((l) => l.block >= fromBlock && l.block <= toBlock && l.roundId === args.roundId)
        .map((l) => ({
          blockNumber: l.block,
          args: { roundId: l.roundId, updatedAt: l.updatedAt },
        })),
  } as unknown as Parameters<typeof checkRounds>[0];
};

describe("round facts: updatedAt is the writing block's time; old phases stay readable", () => {
  // Round 2 written in block 4,001 (stamped T0 + 1,000), observed 12 s earlier.
  const phase1: FakeRound[] = [
    [100n, T0 + 100n, T0 + 112n],
    [101n, T0 + 988n, T0 + 1_000n],
  ];
  const writtenAt = [{ block: 4_001n, roundId: 2n, updatedAt: T0 + 1_000n }];

  test("a round whose AnswerUpdated sits in a block stamped updatedAt passes; phase 1 has no old phase", async () => {
    const r = await checkRounds(chain({ phases: { "1": phase1 }, logs: writtenAt }), FEED, AGG);
    expect(r.problems).toEqual([]);
    expect(r.phase).toBe(1);
    expect(r.notMeasured[0]).toContain("phase 1");
    expect(r.notes[0]).toContain("written in block 4001");
  });

  test("an updatedAt that is not the writing block's time is named", async () => {
    // The event is in block 4,049 (stamped T0 + 1,012): updatedAt would be the observation time.
    const late = [{ block: 4_049n, roundId: 2n, updatedAt: T0 + 1_012n }];
    const r = await checkRounds(chain({ phases: { "1": phase1 }, logs: late }), FEED, AGG);
    expect(r.problems[0]).toContain("is not the writing block's time");
    const wrongField = [{ block: 4_001n, roundId: 2n, updatedAt: T0 + 999n }];
    expect(
      (await checkRounds(chain({ phases: { "1": phase1 }, logs: wrongField }), FEED, AGG))
        .problems[0],
    ).toContain("AnswerUpdated in block 4001");
  });

  test("rounds out of time order, or a latest round after the head block, are named", async () => {
    const swapped: FakeRound[] = [
      [100n, T0 + 1_100n, T0 + 1_112n],
      [101n, T0 + 988n, T0 + 1_000n],
    ];
    expect(
      (await checkRounds(chain({ phases: { "1": swapped }, logs: writtenAt }), FEED, AGG))
        .problems[0],
    ).toContain("is not before the latest round");
    const future: FakeRound[] = [[100n, T0, T0 + HEAD]];
    expect(
      (await checkRounds(chain({ phases: { "1": future }, logs: [] }), FEED, AGG)).problems[0],
    ).toContain("after the head block");
  });

  test("past phase 1, the old phase answers through the proxy; its unknown round gives zeros or reverts", async () => {
    const old: FakeRound[] = Array.from({ length: 37 }, (_, i) => [
      90n,
      T0 + BigInt(i),
      T0 + BigInt(i),
    ]);
    const current: FakeRound[] = [[101n, T0 + 988n, T0 + 1_000n]];
    const logs = [{ block: 4_001n, roundId: 1n, updatedAt: T0 + 1_000n }];
    const zeros = await checkRounds(chain({ phases: { "1": old, "2": current }, logs }), FEED, AGG);
    expect(zeros.problems).toEqual([]);
    expect(zeros.notMeasured).toEqual([]);
    expect(zeros.notes[1]).toBe(
      "phase 1 answers through the proxy up to round 37; its unknown round 38 answers zeros",
    );
    const reverts = await checkRounds(
      chain({ phases: { "1": old, "2": current }, logs, unknown: "revert" }),
      FEED,
      AGG,
    );
    expect(reverts.notes[1]).toContain("unknown round 38 reverts");
    const gone = await checkRounds(
      chain({ phases: { "1": old, "2": current }, logs, oldPhaseReverts: true }),
      FEED,
      AGG,
    );
    expect(gone.problems[0]).toBe("phase 1 round 1 does not answer through the proxy (reverts)");
  });
});
