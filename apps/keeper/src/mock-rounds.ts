// Mock Chainlink rounds for anvil (Chainlink settlement spec §11.1): the keeper writes each day's rounds into the
// local MockProxy feeds before it settles, so every devnet day has a close round. Never used against a live feed.
import { proof } from "@closari/core";
import { type Address, encodePacked, keccak256 } from "viem";
import { aggregatorAbi } from "./abis.ts";
import type { Reader, Round } from "./chainlink.ts";

export type MockRoundRequest = {
  token: Address;
  dayId: number;
  closeTs: number;
  refPrice8: bigint;
};
/** undefined: the default walk; null: write no round for that day; a price: the walk ends at it. */
export type MockRoundPlan = (req: MockRoundRequest) => { price8: bigint } | null | undefined;
export type RoundWrite = { roundId: bigint; answer: bigint; updatedAt: number };
export type MockIo = { reader: Reader; write(feed: Address, w: RoundWrite): Promise<void> };

const MASK64 = (1n << 64n) - 1n;
/** The close round is written 30 s before the bell. */
export const BELL_OFFSET = 30;
/** The walk is sampled every 5 minutes. */
export const SAMPLE_SEC = 300;
/** A new round once the walk moved 0.5% from the last answer (the launch feeds' deviation threshold). */
export const STEP_BPS = 50n;
/** Before a listing, a feed with no round in 20 h gets one (the monitor's feed-age line). */
export const MOCK_FRESH_SEC = 72_000;
/** The answer a feed with no round at all starts from: $100.00. */
export const MOCK_START8 = 10_000_000_000n;

/** A deterministic close within ±2% of the reference, per token and day. */
export function mockClosePrice8(token: Address, dayId: number, refPrice8: bigint): bigint {
  const h = BigInt(keccak256(encodePacked(["address", "uint32"], [token, dayId])));
  const bps = BigInt(Number(h % 401n) - 200);
  return refPrice8 + (refPrice8 * bps) / 10_000n;
}

/** The rounds a feed writes for one day: along a straight walk from the reference at the open to `close8` at
 *  C − 30, a round whenever the walk moved 0.5% from the last answer, then the close round at C − 30. Nothing when
 *  the feed already holds a round at or after C − 30 (a round is never written back in time). */
export function walkRounds(
  latest: Round | null,
  req: MockRoundRequest & { openTs: number },
  close8: bigint,
): RoundWrite[] {
  const stamp = req.closeTs - BELL_OFFSET;
  if (latest && latest.updatedAt >= stamp) return [];
  const phase = latest ? latest.roundId >> 64n : 1n;
  let n = latest ? latest.roundId & MASK64 : 0n;
  let last = latest && latest.answer > 0n ? latest.answer : req.refPrice8;
  const span = BigInt(stamp - req.openTs);
  const out: RoundWrite[] = [];
  for (let t = Math.max(req.openTs, (latest?.updatedAt ?? 0) + 1); t < stamp; t += SAMPLE_SEC) {
    const p = req.refPrice8 + ((close8 - req.refPrice8) * BigInt(t - req.openTs)) / span;
    const move = p > last ? p - last : last - p;
    if (move * 10_000n >= STEP_BPS * last) {
      n += 1n;
      out.push({ roundId: (phase << 64n) | n, answer: p, updatedAt: t });
      last = p;
    }
  }
  n += 1n;
  out.push({ roundId: (phase << 64n) | n, answer: close8, updatedAt: stamp });
  return out;
}

/** The feed's latest round; "reverted" when the proxy reverts (a test switched it off). A transport error is
 *  thrown. */
async function readLatest(r: Reader, feed: Address): Promise<Round | null | "reverted"> {
  try {
    const [roundId, answer, , updatedAt] = await r.readContract({
      address: feed,
      abi: aggregatorAbi,
      functionName: "latestRoundData",
    });
    return roundId === 0n ? null : { roundId, answer, updatedAt: Number(updatedAt) };
  } catch (e) {
    if (proof.isRevert(e)) return "reverted";
    throw e;
  }
}

export class MockRounds {
  plan?: MockRoundPlan;

  constructor(opts: { plan?: MockRoundPlan } = {}) {
    this.plan = opts.plan;
  }

  /** Before settleClose: writes the day's rounds (see walkRounds). Returns how many were written. */
  async ensureClose(
    io: MockIo,
    feed: Address,
    req: MockRoundRequest & { openTs: number },
  ): Promise<number> {
    const p = this.plan?.(req);
    if (p === null) return 0;
    const latest = await readLatest(io.reader, feed);
    if (latest === "reverted") return 0;
    const close8 = p?.price8 ?? mockClosePrice8(req.token, req.dayId, req.refPrice8);
    const writes = walkRounds(latest, req, close8);
    for (const w of writes) await io.write(feed, w);
    return writes.length;
  }

  /** Before a listing: a feed with no round in MOCK_FRESH_SEC gets one at `now` with its last answer, so a bootstrap
   *  reference (spec §8) is fresh. True when a round was written. */
  async ensureFresh(io: MockIo, feed: Address, now: number): Promise<boolean> {
    const latest = await readLatest(io.reader, feed);
    if (latest === "reverted") return false;
    if (latest && latest.updatedAt !== 0 && now - latest.updatedAt <= MOCK_FRESH_SEC) return false;
    if (latest && latest.updatedAt > now) return false;
    const phase = latest ? latest.roundId >> 64n : 1n;
    const n = latest ? (latest.roundId & MASK64) + 1n : 1n;
    const answer = latest && latest.answer > 0n ? latest.answer : MOCK_START8;
    await io.write(feed, { roundId: (phase << 64n) | n, answer, updatedAt: now });
    return true;
  }
}
