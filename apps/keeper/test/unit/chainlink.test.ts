import { describe, expect, test } from "bun:test";
import { type Address, ExecutionRevertedError, HttpRequestError } from "viem";
import { findCloseRound, latestRound, type Reader } from "../../src/chainlink.ts";

const FEED = "0x2222222222222222222222222222222222222222" as Address;
const C = 1_795_640_400;
const MASK = (1n << 64n) - 1n;
const id = (phase: bigint, n: bigint) => (phase << 64n) | n;
/** What a contract revert looks like through viem (core's proof.isRevert: the round is absent). */
const revert = (m: string) => new ExecutionRevertedError({ message: m });

/** A proxy: phase → { aggregator round → updatedAt }. An unknown round answers zeros, or reverts when the phase's
 *  aggregator is an older one (`revertMissing`). latestRoundData reads the current phase. `revert`: every read
 *  reverts; `transport`: every read fails below the contract (a 429, a timeout). */
function fakeProxy(
  phases: Record<number, { rounds: Record<number, number>; revertMissing?: boolean }>,
  current: number,
  opts: { revert?: boolean; transport?: boolean } = {},
) {
  let reads = 0;
  const row = (rid: bigint) => {
    const ph = phases[Number(rid >> 64n)];
    if (!ph) throw revert("no such phase");
    const n = Number(rid & MASK);
    const at = ph.rounds[n];
    if (at === undefined) {
      if (ph.revertMissing && n !== 0) throw revert("No data present");
      return [rid, 0n, 0n, 0n, rid] as const;
    }
    return [rid, 100n + BigInt(n), BigInt(at), BigInt(at), rid] as const;
  };
  const r: Reader = {
    readContract: (async (a: { functionName: string; args?: readonly unknown[] }) => {
      reads++;
      if (opts.transport)
        throw new HttpRequestError({ url: "http://rpc.invalid/", status: 429, details: "busy" });
      if (opts.revert) throw revert("proxy disabled");
      if (a.functionName === "latestRoundData") {
        const cur = phases[current]?.rounds ?? {};
        const n = Math.max(0, ...Object.keys(cur).map(Number));
        return row(id(BigInt(current), BigInt(n)));
      }
      return row(a.args?.[0] as bigint);
    }) as unknown as Reader["readContract"],
  };
  return { r, reads: () => reads };
}

describe("findCloseRound (spec §4.1, §11.1)", () => {
  test("the latest round of the current phase", async () => {
    const { r } = fakeProxy({ 1: { rounds: { 1: C - 3_000, 2: C - 600, 3: C - 60 } } }, 1);
    expect(await findCloseRound(r, FEED, C)).toBe(id(1n, 3n));
  });

  test("a middle round when the next one is after the bell; a round at the bell counts", async () => {
    expect(
      await findCloseRound(
        fakeProxy({ 1: { rounds: { 1: C - 600, 2: C - 60, 3: C + 30 } } }, 1).r,
        FEED,
        C,
      ),
    ).toBe(id(1n, 2n));
    expect(
      await findCloseRound(fakeProxy({ 1: { rounds: { 1: C - 60, 2: C } } }, 1).r, FEED, C),
    ).toBe(id(1n, 2n));
  });

  test("a phase change after the bell: the previous phase's last round before it", async () => {
    const { r } = fakeProxy(
      { 1: { rounds: { 1: C - 100, 2: C - 50, 3: C + 5 } }, 2: { rounds: { 1: C + 10 } } },
      2,
    );
    expect(await findCloseRound(r, FEED, C)).toBe(id(1n, 2n));
  });

  test("a phase change before the bell: the new phase, as the contract reads it (spec §16)", async () => {
    const { r } = fakeProxy(
      { 1: { rounds: { 1: C - 900, 2: C - 600 } }, 2: { rounds: { 1: C - 300, 2: C + 10 } } },
      2,
    );
    expect(await findCloseRound(r, FEED, C)).toBe(id(2n, 1n));
  });

  test("the current phase is empty: the previous phase, with zeros or with reverts for unknown rounds", async () => {
    const zeros = fakeProxy({ 1: { rounds: { 1: C - 900, 2: C - 30 } }, 2: { rounds: {} } }, 2);
    expect(await findCloseRound(zeros.r, FEED, C)).toBe(id(1n, 2n));
    const reverts = fakeProxy(
      { 1: { rounds: { 1: C - 900, 2: C - 30 }, revertMissing: true }, 2: { rounds: {} } },
      2,
    );
    expect(await findCloseRound(reverts.r, FEED, C)).toBe(id(1n, 2n));
  });

  test("a current phase with rounds whose round 1 reverts or reads 0: null (no hint can pass)", async () => {
    // Round 1 reads zeros: the contract refuses phase 1 (0 ≤ C) and round 1 is not a round.
    const zero = fakeProxy(
      { 1: { rounds: { 1: C - 900, 2: C - 30 } }, 2: { rounds: { 2: C - 20, 3: C + 10 } } },
      2,
    );
    expect(await findCloseRound(zero.r, FEED, C)).toBeNull();
    // Round 1 reverts: the contract's plain read of it reverts settleClose.
    const gone = fakeProxy(
      {
        1: { rounds: { 1: C - 900, 2: C - 30 } },
        2: { rounds: { 2: C - 20, 3: C + 10 }, revertMissing: true },
      },
      2,
    );
    expect(await findCloseRound(gone.r, FEED, C)).toBeNull();
  });

  test("nothing before the bell, two phases back, an empty feed or a reverting proxy: null", async () => {
    expect(
      await findCloseRound(fakeProxy({ 1: { rounds: { 1: C + 5 } } }, 1).r, FEED, C),
    ).toBeNull();
    expect(
      await findCloseRound(
        fakeProxy(
          {
            1: { rounds: { 1: C - 100 } },
            2: { rounds: { 1: C + 10 } },
            3: { rounds: { 1: C + 20 } },
          },
          3,
        ).r,
        FEED,
        C,
      ),
    ).toBeNull();
    expect(await findCloseRound(fakeProxy({ 1: { rounds: {} } }, 1).r, FEED, C)).toBeNull();
    const down = fakeProxy({ 1: { rounds: { 1: C - 1 } } }, 1, { revert: true });
    expect(await findCloseRound(down.r, FEED, C)).toBeNull();
    expect(await latestRound(down.r, FEED)).toBeNull();
  });

  test("a transport error, a 429 or a timeout is thrown, never read as no round", async () => {
    const busy = fakeProxy({ 1: { rounds: { 1: C - 1 } } }, 1, { transport: true });
    await expect(findCloseRound(busy.r, FEED, C)).rejects.toBeInstanceOf(HttpRequestError);
    await expect(latestRound(busy.r, FEED)).rejects.toBeInstanceOf(HttpRequestError);
    // A failure in the middle of the search, too.
    let n = 0;
    const flaky: Reader = {
      readContract: (async (a: { functionName: string; args?: readonly unknown[] }) => {
        if (++n === 3) throw new HttpRequestError({ url: "http://rpc.invalid/", status: 503 });
        if (a.functionName === "latestRoundData") return [id(1n, 9n), 1n, 0n, BigInt(C + 9), 0n];
        const k = (a.args?.[0] as bigint) & MASK;
        return [0n, 1n, 0n, BigInt(C - 100 + Number(k) * 10), 0n];
      }) as unknown as Reader["readContract"],
    };
    await expect(findCloseRound(flaky, FEED, C)).rejects.toBeInstanceOf(HttpRequestError);
  });

  test("binary search: a thousand rounds take a few dozen reads", async () => {
    const rounds: Record<number, number> = {};
    for (let n = 1; n <= 1_000; n++) rounds[n] = C - 20_000 + n * 10;
    rounds[1_001] = C + 5;
    const big = fakeProxy({ 1: { rounds } }, 1);
    expect(await findCloseRound(big.r, FEED, C)).toBe(id(1n, 1_000n));
    expect(big.reads()).toBeLessThan(20);
    const old: Record<number, number> = {};
    for (let n = 1; n <= 300; n++) old[n] = C - 10_000 + n;
    const prev = fakeProxy({ 1: { rounds: old }, 2: { rounds: {} } }, 2);
    expect(await findCloseRound(prev.r, FEED, C)).toBe(id(1n, 300n));
    expect(prev.reads()).toBeLessThan(40);
  });
});
