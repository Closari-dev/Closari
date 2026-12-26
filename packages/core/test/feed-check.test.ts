import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  type Address,
  ContractFunctionRevertedError,
  getContractError,
  type Hex,
  HttpRequestError,
  InternalRpcError,
  RpcRequestError,
} from "viem";
import { getCallError } from "viem/utils";
import {
  checkFeed,
  checkRounds,
  type FeedFacts,
  PROXY_ABI,
  readFacts,
} from "../scripts/feed-check.ts";
import { safeErrorText } from "../scripts/safe-error.ts";

const FEED = "0x04689a41629776563E6822F76f2e57D148d28513" as Address;
const AGG = "0x00000000000000000000000000000000000a6600" as Address;
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const PHASE1 = 1n << 64n;
/** Runtime code as solc writes it: an immutable address is a 32-byte word after a PUSH32 (7f). */
const codeWith = (immutable: Address): Hex =>
  `0x60806040527f${immutable.slice(2).toLowerCase().padStart(64, "0")}3314610040575f80fd`;
const SVR_PROXY = "0x00000000000000000000000000000000000c8800" as Address;

type Read = "latestRoundData" | "getRoundData";
/** The contract's own revert, as a node answers one without data. */
const contractRevert = (functionName: Read) =>
  new ContractFunctionRevertedError({
    abi: PROXY_ABI,
    functionName,
    message: "execution reverted",
  });
/** A node failure as readContract throws it: viem files any -32603 answer to an eth_call as a contract revert whose
 *  reason is the node's message. */
const nodeFailure = (functionName: Read) => {
  const e = getContractError(
    getCallError(
      new InternalRpcError(
        new RpcRequestError({
          body: {},
          error: { code: InternalRpcError.code, message: "header not found" },
          url: "https://rpc.example.invalid",
        }),
      ),
      {},
    ),
    { abi: PROXY_ABI, functionName, args: functionName === "getRoundData" ? [1n] : [] },
  );
  expect(e.walk((x) => x instanceof ContractFunctionRevertedError)).not.toBeNull();
  return e;
};

const good = (over: Partial<FeedFacts> = {}): FeedFacts => ({
  decimals: 8,
  description: "Coinbase NVDA",
  accessController: ZERO,
  aggregator: AGG,
  phaseId: 1,
  phaseAggregator: AGG,
  roundId: PHASE1 | 7n,
  answer: 18_812_000_000n,
  updatedAt: 1_795_000_000,
  aggregatorLatest: { roundId: 7n, answer: 18_812_000_000n },
  aggregatorCode: codeWith(SVR_PROXY),
  ...over,
});
const STANDARD = "standard proxy: its aggregator's code does not hold this proxy's address";

describe("D10 feed check", () => {
  test("a healthy launch feed passes; the dataset comparison is not measured without a closes file", () => {
    const r = checkFeed("NVDA", FEED, good());
    expect(r.problems).toEqual([]);
    expect(r.notMeasured).toHaveLength(1);
    expect(checkFeed("NVDA", FEED, good({ description: "Coinbase NVDA / USD" })).problems).toEqual(
      [],
    );
  });

  test("each failing fact is named", () => {
    expect(checkFeed("NVDA", FEED, good({ decimals: 18 })).problems[0]).toContain("decimals 18");
    // Another stock, the feed that runs all day, and the old chain's names.
    for (const description of ["Coinbase TSLA", "Coinbase NVDA (24/7)", "RHNVDA / USD"])
      expect(checkFeed("NVDA", FEED, good({ description })).problems[0]).toContain(
        "does not name NVDA",
      );
    expect(checkFeed("NVDA", FEED, good({ accessController: AGG })).problems[0]).toContain(
      "access controller",
    );
    expect(
      checkFeed("NVDA", FEED, good({ answer: 0n, aggregatorLatest: { roundId: 7n, answer: 0n } }))
        .problems[0],
    ).toContain("not positive");
  });

  test("the proxy shape: phaseId() and aggregator() non-zero, phaseAggregators(phaseId()) is aggregator()", () => {
    const other = "0x00000000000000000000000000000000000b7700" as Address;
    expect(checkFeed("NVDA", FEED, good({ phaseAggregator: other })).problems).toEqual([
      `phaseAggregators(1) is ${other}, aggregator() is ${AGG} (not the proxy shape)`,
    ]);
    expect(checkFeed("NVDA", FEED, good({ phaseId: 0 })).problems[0]).toContain("phaseId() is 0");
    expect(
      checkFeed("NVDA", FEED, good({ aggregator: ZERO, phaseAggregator: ZERO })).problems[0],
    ).toContain("aggregator() is zero");
    // Case does not matter.
    expect(
      checkFeed(
        "NVDA",
        FEED,
        good({ phaseAggregator: FEED.toLowerCase() as Address, aggregator: FEED }),
      ).problems,
    ).toEqual([]);
  });

  test("the aggregator's latest round and answer must be the proxy's, phase prefix removed; open reads are a note", () => {
    const ok = checkFeed("NVDA", FEED, good());
    expect(ok.notes).toEqual([
      STANDARD,
      "aggregator direct reads: open (Closari reads through the proxy)",
    ]);
    expect(
      checkFeed("NVDA", FEED, good({ aggregatorLatest: { roundId: 8n, answer: 18_812_000_000n } }))
        .problems[0],
    ).toContain("disagrees with the proxy's round 7");
    expect(
      checkFeed("NVDA", FEED, good({ aggregatorLatest: { roundId: 7n, answer: 18_812_000_001n } }))
        .problems[0],
    ).toContain("disagrees");
    // The full proxy id is not the aggregator's id.
    expect(
      checkFeed(
        "NVDA",
        FEED,
        good({ aggregatorLatest: { roundId: PHASE1 | 7n, answer: 18_812_000_000n } }),
      ).problems[0],
    ).toContain("disagrees");
    const closed = checkFeed("NVDA", FEED, good({ aggregatorLatest: null }));
    expect(closed.problems).toEqual([]);
    expect(closed.notes).toEqual([
      STANDARD,
      "aggregator direct reads: closed (Closari reads through the proxy)",
    ]);
    expect(closed.notMeasured[0]).toContain("its direct read reverts");
  });

  test("a proxy whose address is in its aggregator's code is that aggregator's SVR proxy: a problem", () => {
    // Every launch aggregator holds the address of its own SVR proxy, a different proxy from the configured one.
    const standard = checkFeed("NVDA", FEED, good());
    expect(standard.problems).toEqual([]);
    expect(standard.notes).toContain(STANDARD);
    const svr = checkFeed("NVDA", FEED, good({ aggregatorCode: codeWith(FEED) }));
    expect(svr.problems).toEqual([
      `this proxy is the SVR proxy of its aggregator ${AGG}: a new round stays hidden from it until the aggregator's cutoff has passed; use the feed's standard proxy (spec §4.1, C31)`,
    ]);
    expect(svr.notes).not.toContain(STANDARD);
    // The code is hex from a node: upper case is the same address.
    const upper = `0x${codeWith(FEED).slice(2).toUpperCase()}` as Hex;
    expect(checkFeed("NVDA", FEED, good({ aggregatorCode: upper })).problems).toHaveLength(1);
  });

  test("an aggregator without code cannot be told apart: a problem, never a standard proxy", () => {
    const r = checkFeed("NVDA", FEED, good({ aggregatorCode: undefined }));
    expect(r.problems).toEqual([`aggregator ${AGG} has no code`]);
    expect(r.notes).not.toContain(STANDARD);
  });

  test("the answer must lie within a factor of 2 of the dataset's last close, inclusive", () => {
    const close = 10_000_000_000n;
    const at = (answer: bigint) => good({ answer, aggregatorLatest: { roundId: 7n, answer } });
    expect(checkFeed("NVDA", FEED, at(20_000_000_000n), close).problems).toEqual([]);
    expect(checkFeed("NVDA", FEED, at(5_000_000_000n), close).problems).toEqual([]);
    expect(checkFeed("NVDA", FEED, at(20_000_000_001n), close).problems[0]).toContain(
      "factor of 2",
    );
    expect(checkFeed("NVDA", FEED, at(4_999_999_999n), close).problems[0]).toContain("factor of 2");
    expect(checkFeed("NVDA", FEED, good(), close).notMeasured).toEqual([]);
  });

  test("the answer must fit int64 and pass the listing scale guard, 20 to 1,000,000 ticks inclusive", () => {
    const tick = 50_000_000n; // $0.50: $10 to $500,000
    const at = (answer: bigint) => good({ answer, aggregatorLatest: { roundId: 7n, answer } });
    expect(checkFeed("NVDA", FEED, at(1_000_000_000n), undefined, tick).problems).toEqual([]);
    expect(checkFeed("NVDA", FEED, at(50_000_000_000_000n)).problems).toEqual([]);
    expect(checkFeed("NVDA", FEED, at(999_999_999n), undefined, tick).problems[0]).toContain(
      "scale guard",
    );
    expect(checkFeed("NVDA", FEED, at(50_000_000_000_001n)).problems[0]).toContain("scale guard");
    const huge = checkFeed("NVDA", FEED, at(1n << 63n)).problems;
    expect(huge[0]).toContain("does not fit int64");
    expect(huge[1]).toContain("scale guard");
    // The guard follows the configured tick: $188.12 is above 1,000,000 ticks of $0.0001.
    expect(checkFeed("NVDA", FEED, good(), undefined, 10_000n).problems[0]).toContain(
      "scale guard",
    );
  });

  const proxyValues: Record<string, unknown> = {
    decimals: 8,
    description: "Coinbase NVDA",
    accessController: ZERO,
    aggregator: AGG,
    phaseId: 1,
    phaseAggregators: AGG,
    latestRoundData: [PHASE1 | 7n, 18_812_000_000n, 1_795_000_000n, 1_795_000_012n, PHASE1 | 7n],
  };
  type Call = {
    address: Address;
    functionName: string;
    args?: readonly unknown[];
    blockNumber?: bigint;
  };
  type CodeCall = { address: Address; blockNumber?: bigint };
  const chainWith = (
    aggregatorRead: () => unknown,
    seen: Call[] = [],
    getCode: (c: CodeCall) => Promise<Hex | undefined> = async () => codeWith(SVR_PROXY),
  ) =>
    ({
      getBlockNumber: async () => 123_456n,
      getCode,
      readContract: async (c: Call) => {
        seen.push(c);
        if (c.address === AGG) return aggregatorRead();
        if (c.address !== FEED) throw new Error(`unexpected read of ${c.address}`);
        return proxyValues[c.functionName];
      },
    }) as unknown as Parameters<typeof readFacts>[0];

  test("readFacts reads the proxy, its phase aggregator and the aggregator's own round, all at one block", async () => {
    const seen: Call[] = [];
    const f = await readFacts(
      chainWith(() => [7n, 18_812_000_000n, 1_795_000_000n, 1_795_000_012n, 7n], seen),
      FEED,
    );
    expect(f).toEqual(good({ updatedAt: 1_795_000_012 }));
    expect(seen.every((c) => c.blockNumber === 123_456n)).toBe(true);
    expect(seen.find((c) => c.functionName === "phaseAggregators")?.args).toEqual([1]);
    expect(seen.some((c) => c.address === AGG && c.functionName === "latestRoundData")).toBe(true);
    expect(checkFeed("NVDA", FEED, f).problems).toEqual([]);
  });

  test("readFacts reads the aggregator's code at the same block; a failing getCode is thrown like any other read", async () => {
    const aggregatorRound = () => [7n, 18_812_000_000n, 1_795_000_000n, 1_795_000_012n, 7n];
    const codeCalls: CodeCall[] = [];
    const f = await readFacts(
      chainWith(aggregatorRound, [], async (c) => {
        codeCalls.push(c);
        return codeWith(FEED);
      }),
      FEED,
    );
    expect(codeCalls).toEqual([{ address: AGG, blockNumber: 123_456n }]);
    expect(checkFeed("NVDA", FEED, f).problems[0]).toContain("is the SVR proxy of its aggregator");
    const err = new HttpRequestError({ url: "https://rpc.example.invalid", details: "refused" });
    await expect(
      readFacts(
        chainWith(aggregatorRound, [], async () => {
          throw err;
        }),
        FEED,
      ),
    ).rejects.toBe(err);
  });

  test("a reverting direct aggregator read is recorded as closed; a network failure is thrown", async () => {
    const closed = await readFacts(
      chainWith(() => {
        throw contractRevert("latestRoundData");
      }),
      FEED,
    );
    expect(closed.aggregatorLatest).toBeNull();
    const err = new Error("fetch failed");
    await expect(
      readFacts(
        chainWith(() => {
          throw err;
        }),
        FEED,
      ),
    ).rejects.toBe(err);
  });

  test("a node failure that viem files as a revert is thrown, never recorded as a closed aggregator read", async () => {
    const err = nodeFailure("latestRoundData");
    await expect(
      readFacts(
        chainWith(() => {
          throw err;
        }),
        FEED,
      ),
    ).rejects.toBe(err);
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
        env: { ...process.env, RPC_8453: `http://127.0.0.1:1/v2/${key}` },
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
  /** Every getRoundData fails with this (a node failure, not the contract's answer). */
  getRoundDataFails?: Error;
}) => {
  const latestPhase = BigInt(Math.max(...Object.keys(opts.phases).map(Number)));
  const rounds = opts.phases[latestPhase.toString()] ?? [];
  const round = (id: bigint) => {
    const p = id >> 64n;
    const r = id & ((1n << 64n) - 1n);
    const list = opts.phases[p.toString()];
    const row = list?.[Number(r) - 1];
    if (p < latestPhase && opts.oldPhaseReverts) throw contractRevert("getRoundData");
    if (!row || r === 0n) {
      if (p < latestPhase && opts.unknown === "revert") throw contractRevert("getRoundData");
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
      if (functionName === "getRoundData" && args) {
        if (opts.getRoundDataFails) throw opts.getRoundDataFails;
        return round(args[0]);
      }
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

  test("a node failure that viem files as a revert ends the run: it is never a missing round", async () => {
    const err = nodeFailure("getRoundData");
    await expect(
      checkRounds(
        chain({ phases: { "1": phase1 }, logs: writtenAt, getRoundDataFails: err }),
        FEED,
        AGG,
      ),
    ).rejects.toBe(err);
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
