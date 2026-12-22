import { describe, expect, test } from "bun:test";
import {
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  type PublicClient,
} from "viem";
import { chainReader } from "../../src/reader.ts";
import { A, CONTRACTS, outOfRange } from "../support/index.ts";

const ZERO_ADDR = A(0);
type Call = { blockNumber?: bigint; functionName: string };
/** A client whose readContract answers from `answer`, recording each call. */
const reader = (answer: (c: Call) => unknown) => {
  const calls: Call[] = [];
  const client = {
    readContract: async (c: Call) => {
      calls.push(c);
      const v = answer(c);
      if (v instanceof Error) throw v;
      return v;
    },
  } as unknown as PublicClient;
  return { r: chainReader(client, CONTRACTS, () => {}), calls };
};

const day = (createdTs: bigint) => ({
  createdTs,
  openTs: 2n,
  closeTs: 3n,
  clFeed: A(9),
  tieBandBps: 50,
  refRoundId: (1n << 64n) | 1n,
  multiplierSnapshot: 10n ** 18n,
  refPrice8: 5n,
  markets: [A(1)],
});

describe("chainReader historical reads", () => {
  test("pruned state falls back to a head read", async () => {
    const { r, calls } = reader((c) =>
      c.blockNumber === undefined
        ? 7n
        : new BaseError("missing trie node 0xabc (path ) state is not available"),
    );
    expect(await r.claimable(A(1), A(2), 10n)).toBe(7n);
    expect(calls.map((c) => c.blockNumber)).toEqual([10n, undefined]);
  });
  test("a node that has not reached the block yet throws, so the page is retried", async () => {
    for (const msg of ["header not found", "unknown block", "block not found"]) {
      const { r, calls } = reader(() => new BaseError(msg));
      await expect(r.claimable(A(1), A(2), 10n)).rejects.toThrow(msg);
      expect(calls.length).toBe(1);
    }
  });
  test("anvil says both with one sentence: below its height the state is gone, above it the node is behind", async () => {
    const { r, calls } = reader((c) => (c.blockNumber === undefined ? 7n : outOfRange(4_500, 10)));
    expect(await r.claimable(A(1), A(2), 10n)).toBe(7n);
    expect(calls.map((c) => c.blockNumber)).toEqual([10n, undefined]);
    expect(await reader(() => outOfRange(4_500, 10)).r.poolSnapshot(10n)).toBeNull();
    // Not reached yet: thrown, so the page is retried; never answered from an earlier head.
    const behind = reader(() => outOfRange(4_500, 4_501));
    await expect(behind.r.claimable(A(1), A(2), 4_501n)).rejects.toThrow("requested was 4501");
    expect(behind.calls.length).toBe(1);
    await expect(reader(() => outOfRange(4_500, 4_501)).r.poolSnapshot(4_501n)).rejects.toThrow(
      "requested was 4501",
    );
  });
  test("a pool snapshot is null on pruned state and throws on a lagging node", async () => {
    expect(
      await reader(() => new BaseError("historical state not available")).r.poolSnapshot(5n),
    ).toBeNull();
    await expect(
      reader(() => new BaseError("header not found")).r.poolSnapshot(5n),
    ).rejects.toThrow();
  });
  test("a deleted request (owner 0) is unavailable, not zeros", async () => {
    const gone = await reader(() => [ZERO_ADDR, 0n, ZERO_ADDR, 0n]).r.request(1n, 5n);
    expect(gone).toEqual({
      available: false,
      owner: null,
      requestedAt: null,
      receiver: null,
      shares: null,
    });
    const ok = await reader(() => [A(2), 100n, A(3), 9n]).r.request(1n, 5n);
    expect([ok.available, ok.receiver, ok.requestedAt]).toEqual([true, A(3), 100]);
  });
  test("a zero dayInfo struct for a listed day is unavailable, keeping the market list", async () => {
    const gone = await reader(() => day(0n)).r.dayInfo(A(4), 20782, 5n);
    expect([gone.available, gone.tieBandBps, gone.refRoundId, gone.openTs, gone.markets]).toEqual([
      false,
      null,
      null,
      null,
      [A(1)],
    ]);
    const ok = await reader(() => day(1n)).r.dayInfo(A(4), 20782, 5n);
    expect([ok.available, ok.tieBandBps, ok.refRoundId, ok.clFeed]).toEqual([
      true,
      50,
      (1n << 64n) | 1n,
      A(9),
    ]);
  });
});

describe("chainReader symbol()", () => {
  const abi = [
    { type: "function", name: "symbol", inputs: [], outputs: [], stateMutability: "view" },
  ] as never;
  test("null for a revert or empty return data", async () => {
    const rev = new ContractFunctionRevertedError({
      abi,
      functionName: "symbol",
      message: "execution reverted",
    });
    expect(await reader(() => rev).r.symbol(A(1))).toBeNull();
    const zero = new ContractFunctionZeroDataError({ functionName: "symbol" });
    expect(await reader(() => zero).r.symbol(A(1))).toBeNull();
  });
  test("a network error is not 'no symbol'", async () => {
    await expect(reader(() => new BaseError("fetch failed")).r.symbol(A(1))).rejects.toThrow();
    await expect(reader(() => new Error("boom")).r.symbol(A(1))).rejects.toThrow();
  });
  test("a symbol is returned", async () => {
    expect(await reader(() => "NVDA").r.symbol(A(1))).toBe("NVDA");
  });
});

describe("chainReader description()", () => {
  const abi = [
    { type: "function", name: "description", inputs: [], outputs: [], stateMutability: "view" },
  ] as never;
  test("the feed's description, or null for a revert or empty return data", async () => {
    expect(await reader(() => "RHNVDA / USD").r.description(A(9))).toBe("RHNVDA / USD");
    const rev = new ContractFunctionRevertedError({
      abi,
      functionName: "description",
      message: "execution reverted",
    });
    expect(await reader(() => rev).r.description(A(9))).toBeNull();
    const zero = new ContractFunctionZeroDataError({ functionName: "description" });
    expect(await reader(() => zero).r.description(A(9))).toBeNull();
  });
  test("a network error is not 'no description'", async () => {
    await expect(reader(() => new BaseError("fetch failed")).r.description(A(9))).rejects.toThrow();
  });
});
