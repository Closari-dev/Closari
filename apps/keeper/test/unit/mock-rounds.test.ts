import { describe, expect, test } from "bun:test";
import { type Address, ExecutionRevertedError, HttpRequestError } from "viem";
import type { Reader } from "../../src/chainlink.ts";
import {
  BELL_OFFSET,
  MOCK_FRESH_SEC,
  MockRounds,
  mockClosePrice8,
  type RoundWrite,
  STEP_BPS,
  walkRounds,
} from "../../src/mock-rounds.ts";

const TOKEN = "0x00000000000000000000000000000000000000a1" as Address;
const FEED = "0x00000000000000000000000000000000000000c1" as Address;
const OPEN = 1_795_617_000;
const C = 1_795_640_400;
const REF = 10_000_000_000n;
const req = { token: TOKEN, dayId: 20782, closeTs: C, refPrice8: REF, openTs: OPEN };
const id = (p: bigint, n: bigint) => (p << 64n) | n;

/** A feed whose latest round is `latest` (null: none written; "revert": every read reverts; "transport": every
 *  read fails below the contract); writes are recorded. */
function io(
  latest: { roundId: bigint; answer: bigint; updatedAt: number } | null | "revert" | "transport",
) {
  const writes: RoundWrite[] = [];
  const reader: Reader = {
    readContract: (async () => {
      if (latest === "revert") throw new ExecutionRevertedError({ message: "proxy disabled" });
      if (latest === "transport")
        throw new HttpRequestError({ url: "http://rpc.invalid/", status: 429 });
      if (latest === null) return [0n, 0n, 0n, 0n, 0n];
      return [
        latest.roundId,
        latest.answer,
        BigInt(latest.updatedAt),
        BigInt(latest.updatedAt),
        latest.roundId,
      ];
    }) as unknown as Reader["readContract"],
  };
  return { reader, writes, write: async (_f: Address, w: RoundWrite) => void writes.push(w) };
}

describe("mock rounds (spec §11.1)", () => {
  test("the close price is deterministic and within ±2% of the reference", () => {
    const p = mockClosePrice8(TOKEN, 20782, REF);
    expect(p).toBe(mockClosePrice8(TOKEN, 20782, REF));
    expect(p >= (REF * 98n) / 100n && p <= (REF * 102n) / 100n).toBe(true);
  });

  test("the walk writes a round per 0.5% step and the close round at C − 30", () => {
    const latest = { roundId: id(1n, 5n), answer: REF, updatedAt: OPEN - 3_600 };
    const close8 = 10_180_000_000n; // +1.8%
    const w = walkRounds(latest, req, close8);
    expect(w.length).toBeGreaterThan(2);
    w.forEach((x, i) => {
      expect(x.roundId).toBe(id(1n, 6n + BigInt(i)));
    });
    const last = w[w.length - 1] as RoundWrite;
    expect(last).toEqual({
      roundId: id(1n, 5n + BigInt(w.length)),
      answer: close8,
      updatedAt: C - BELL_OFFSET,
    });
    let prev = REF;
    for (const x of w.slice(0, -1)) {
      const move = x.answer > prev ? x.answer - prev : prev - x.answer;
      expect(move * 10_000n >= STEP_BPS * prev).toBe(true);
      expect(x.updatedAt).toBeLessThan(C - BELL_OFFSET);
      prev = x.answer;
    }
  });

  test("nothing when the feed already holds a round at or after C − 30; phase 1 round 1 on an empty feed", () => {
    expect(walkRounds({ roundId: id(2n, 9n), answer: REF, updatedAt: C - 30 }, req, REF)).toEqual(
      [],
    );
    const fresh = walkRounds(null, req, REF);
    expect(fresh).toEqual([{ roundId: id(1n, 1n), answer: REF, updatedAt: C - 30 }]);
  });

  test("ensureClose follows the plan: a forced price, or no round at all; a reverting feed is left alone", async () => {
    const r = new MockRounds();
    const a = io({ roundId: id(1n, 1n), answer: REF, updatedAt: OPEN - 60 });
    r.plan = () => ({ price8: 10_050_000_000n });
    expect(await r.ensureClose(a, FEED, req)).toBeGreaterThan(0);
    expect(a.writes.at(-1)?.answer).toBe(10_050_000_000n);
    const b = io({ roundId: id(1n, 1n), answer: REF, updatedAt: OPEN - 60 });
    r.plan = () => null;
    expect(await r.ensureClose(b, FEED, req)).toBe(0);
    r.plan = undefined;
    const c = io("revert");
    expect(await r.ensureClose(c, FEED, req)).toBe(0);
    expect([b.writes, c.writes]).toEqual([[], []]);
    // A transport error is not a reverting feed: it is thrown, and nothing is written.
    const t = io("transport");
    await expect(r.ensureClose(t, FEED, req)).rejects.toBeInstanceOf(HttpRequestError);
    expect(t.writes).toEqual([]);
  });

  test("ensureFresh writes one round at `now` only when the feed is older than 20 h", async () => {
    const r = new MockRounds();
    const old = io({ roundId: id(1n, 4n), answer: REF, updatedAt: C - MOCK_FRESH_SEC - 1 });
    expect(await r.ensureFresh(old, FEED, C)).toBe(true);
    expect(old.writes).toEqual([{ roundId: id(1n, 5n), answer: REF, updatedAt: C }]);
    const recent = io({ roundId: id(1n, 4n), answer: REF, updatedAt: C - MOCK_FRESH_SEC });
    expect(await r.ensureFresh(recent, FEED, C)).toBe(false);
    expect(await r.ensureFresh(io("revert"), FEED, C)).toBe(false);
    await expect(r.ensureFresh(io("transport"), FEED, C)).rejects.toBeInstanceOf(HttpRequestError);
  });
});
