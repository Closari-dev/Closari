import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { type Address, ContractFunctionRevertedError, HttpRequestError } from "viem";
import {
  checkFeed,
  checkRounds,
  type FeedFacts,
  MULTICALL3,
  PROXY_ABI,
  readFacts,
} from "../scripts/feed-check.ts";
import { safeErrorText } from "../scripts/safe-error.ts";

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

  test("the answer must fit int64 and pass the listing scale guard, 20 to 1,000,000 ticks inclusive", () => {
    const tick = 50_000_000n; // $0.50: $10 to $500,000
    expect(
      checkFeed("NVDA", FEED, good({ answer: 1_000_000_000n }), undefined, tick).problems,
    ).toEqual([]);
    expect(checkFeed("NVDA", FEED, good({ answer: 50_000_000_000_000n })).problems).toEqual([]);
    expect(
      checkFeed("NVDA", FEED, good({ answer: 999_999_999n }), undefined, tick).problems[0],
    ).toContain("scale guard");
    expect(checkFeed("NVDA", FEED, good({ answer: 50_000_000_000_001n })).problems[0]).toContain(
      "scale guard",
    );
    const huge = checkFeed("NVDA", FEED, good({ answer: 1n << 63n })).problems;
    expect(huge[0]).toContain("does not fit int64");
    expect(huge[1]).toContain("scale guard");
    // The guard follows the configured tick: $188.12 is above 1,000,000 ticks of $0.0001.
    expect(checkFeed("NVDA", FEED, good(), undefined, 10_000n).problems[0]).toContain(
      "scale guard",
    );
  });

  // The direct aggregator read goes through Multicall3's aggregate3 (allowFailure), so the aggregator sees a contract
  // caller: an eth_call from no account has msg.sender == tx.origin, which a SimpleReadAccessController admits.
  const proxyValues: Record<string, unknown> = {
    decimals: 8,
    description: "RHNVDA / USD",
    accessController: ZERO,
    aggregator: AGG,
    latestRoundData: [7n, 18_812_000_000n, 1_795_000_000n, 1_795_000_012n, 7n],
  };
  type Call = { address: Address; functionName: string; args?: readonly unknown[] };
  const viaMulticall = (
    inner: { success: boolean; returnData: `0x${string}` },
    seen: Call[] = [],
  ) =>
    ({
      readContract: async (c: Call) => {
        seen.push(c);
        if (c.address === MULTICALL3) return [inner];
        if (c.address !== FEED) throw new Error(`unexpected read of ${c.address}`);
        return proxyValues[c.functionName];
      },
    }) as unknown as Parameters<typeof readFacts>[0];

  test("readFacts reads the proxy; a direct aggregator read from a contract that fails means gated", async () => {
    const seen: Call[] = [];
    const f = await readFacts(viaMulticall({ success: false, returnData: "0x" }, seen), FEED);
    expect(f).toEqual(good({ updatedAt: 1_795_000_012 }));
    const mc = seen.find((c) => c.address === MULTICALL3);
    expect(mc?.functionName).toBe("aggregate3");
    const [calls] = (mc?.args ?? []) as [
      { target: Address; allowFailure: boolean; callData: string }[],
    ];
    expect(calls).toEqual([{ target: AGG, allowFailure: true, callData: "0xfeaf968c" }]);
    expect(seen.some((c) => c.address === AGG)).toBe(false);
  });

  test("an inner success from the contract caller means the aggregator is not gated, and the check fails", async () => {
    const f = await readFacts(
      viaMulticall({ success: true, returnData: `0x${"00".repeat(160)}` }),
      FEED,
    );
    expect(f.aggregatorGated).toBe(false);
    expect(checkFeed("NVDA", FEED, f).problems[0]).toContain("expected gated");
  });

  test("a failing outer call (network, or no Multicall3 code) is thrown, not taken for gating", async () => {
    for (const err of [
      new Error("fetch failed"),
      new ContractFunctionRevertedError({ abi: PROXY_ABI, functionName: "latestRoundData" }),
    ]) {
      const client = {
        readContract: async (c: Call) => {
          if (c.address === MULTICALL3) throw err;
          return proxyValues[c.functionName];
        },
      } as unknown as Parameters<typeof readFacts>[0];
      await expect(readFacts(client, FEED)).rejects.toBe(err);
    }
  });
});

describe("errors print without the RPC URL", () => {
  const URL_WITH_KEY = "https://rpc.example.invalid/v2/k3yS3cr3tValue";

  test("a viem HTTP error prints its short message; a plain error its name; a URL left over is blanked", () => {
    const e = new HttpRequestError({
      url: URL_WITH_KEY,
      body: { method: "eth_call" },
      details: "refused",
    });
    expect(e.message).toContain("k3yS3cr3tValue");
    expect(safeErrorText(e)).toBe("HTTP request failed.");
    expect(safeErrorText(new Error(`request to ${URL_WITH_KEY} failed`))).toBe("Error");
    expect(safeErrorText({ shortMessage: `bad ${URL_WITH_KEY} here` })).toBe("bad <url> here");
    expect(safeErrorText("x")).toBe("unknown error");
  });

  test("feed-check, failing on an RPC URL that holds a key, exits 1 and never prints the URL", async () => {
    const key = "k3yS3cr3tValue";
    const proc = Bun.spawn(
      ["bun", "run", join(import.meta.dir, "..", "scripts", "feed-check.ts")],
      {
        env: { ...process.env, RPC_4663: `http://127.0.0.1:1/v2/${key}` },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code).toBe(1);
    expect(err).toContain("feed-check failed: HTTP request failed.");
    expect(out + err).not.toContain(key);
    expect(out + err).not.toContain("127.0.0.1:1");
  }, 60_000);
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
