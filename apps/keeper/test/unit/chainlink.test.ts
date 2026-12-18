import { describe, expect, test } from "bun:test";
import type { Address } from "viem";
import { findRound, latestRound, type Reader } from "../../src/chainlink.ts";

const FEED = "0x2222222222222222222222222222222222222222" as Address;
const C = 1_795_640_400;
const id = (phase: bigint, n: bigint) => (phase << 64n) | n;

/** rounds: aggregator round number → updatedAt, all in `phase`. */
function fakeFeed(phase: bigint, rounds: Record<number, number>, opts: { revert?: boolean } = {}) {
  const reads: string[] = [];
  const latestN = Math.max(0, ...Object.keys(rounds).map(Number));
  const row = (rid: bigint) => {
    const n = Number(rid & ((1n << 64n) - 1n));
    const at = rounds[n];
    if (at === undefined) throw new Error("No data present");
    return [rid, 100n + BigInt(n), 0n, BigInt(at), rid] as const;
  };
  const r: Reader = {
    readContract: (async (a: { functionName: string; args?: readonly unknown[] }) => {
      reads.push(a.functionName);
      if (opts.revert) throw new Error("proxy disabled");
      if (a.functionName === "latestRoundData")
        return latestN === 0 ? [0n, 0n, 0n, 0n, 0n] : row(id(phase, BigInt(latestN)));
      return row(a.args?.[0] as bigint);
    }) as unknown as Reader["readContract"],
  };
  return { r, reads };
}

describe("findRound", () => {
  test("the last round at or before the bell", async () => {
    const { r } = fakeFeed(1n, { 9: C - 3_000, 10: C - 60, 11: C + 30 });
    expect(await findRound(r, FEED, C)).toEqual({
      roundId: id(1n, 10n),
      answer: 110n,
      updatedAt: C - 60,
    });
  });

  test("a round exactly at the bell counts", async () => {
    const { r } = fakeFeed(1n, { 4: C });
    expect((await findRound(r, FEED, C))?.roundId).toBe(id(1n, 4n));
  });

  test("a stale round is still the right round (freshness is the oracle's call)", async () => {
    const { r } = fakeFeed(2n, { 1: C - 86_400 });
    expect((await findRound(r, FEED, C))?.roundId).toBe(id(2n, 1n));
  });

  test("the phase's first round is after the bell: null (the oracle accepts round id 0)", async () => {
    const { r } = fakeFeed(3n, { 1: C + 10, 2: C + 20 });
    expect(await findRound(r, FEED, C)).toBeNull();
  });

  test("no rounds at all, or a reverting proxy: null", async () => {
    expect(await findRound(fakeFeed(1n, {}).r, FEED, C)).toBeNull();
    expect(await findRound(fakeFeed(1n, { 3: C - 1 }, { revert: true }).r, FEED, C)).toBeNull();
    expect(await latestRound(fakeFeed(1n, { 3: C - 1 }, { revert: true }).r, FEED)).toBeNull();
  });

  test("gives up after maxSteps", async () => {
    const rounds: Record<number, number> = { 1: C - 10 };
    for (let n = 2; n <= 50; n++) rounds[n] = C + n;
    const { r } = fakeFeed(1n, rounds);
    expect(await findRound(r, FEED, C, 10)).toBeNull();
    expect((await findRound(r, FEED, C, 100))?.roundId).toBe(id(1n, 1n));
  });
});
