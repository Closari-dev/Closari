import { proof } from "@closari/core";
import type { Address, PublicClient } from "viem";
import { aggregatorAbi } from "./abis.ts";

export type Reader = { readContract: PublicClient["readContract"] };
export type Round = { roundId: bigint; answer: bigint; updatedAt: number };

const MASK64 = (1n << 64n) - 1n;
const id = (phase: bigint, n: bigint) => (phase << 64n) | n;
const written = (u: number | null): u is number => u !== null && u !== 0;

/** The proxy's latest round (its id carries the current phase, even when that phase has no round yet), or null
 *  when the proxy reverts or has no phase at all. Any other error (transport, rate limit, timeout) is thrown: it
 *  never means "no round". */
export async function latestRound(r: Reader, feed: Address): Promise<Round | null> {
  try {
    const [roundId, answer, , updatedAt] = await r.readContract({
      address: feed,
      abi: aggregatorAbi,
      functionName: "latestRoundData",
    });
    return roundId === 0n ? null : { roundId, answer, updatedAt: Number(updatedAt) };
  } catch (e) {
    if (proof.isRevert(e)) return null;
    throw e;
  }
}

/** A round's updatedAt through the proxy: 0 when absent (zeros), null when the read reverts. Any other error is
 *  thrown. */
async function updatedAtOf(r: Reader, feed: Address, roundId: bigint): Promise<number | null> {
  try {
    const [, , , updatedAt] = await r.readContract({
      address: feed,
      abi: aggregatorAbi,
      functionName: "getRoundData",
      args: [roundId],
    });
    return Number(updatedAt);
  } catch (e) {
    if (proof.isRevert(e)) return null;
    throw e;
  }
}

/** The largest n in [1, hi] with 0 < updatedAt ≤ closeTs, given that round 1 qualifies: rounds inside a phase are
 *  written in order, so updatedAt never decreases with n. */
async function lastAtOrBefore(
  r: Reader,
  feed: Address,
  phase: bigint,
  hi: bigint,
  closeTs: number,
): Promise<bigint> {
  let lo = 1n;
  let top = hi;
  while (lo < top) {
    const mid = (lo + top + 1n) / 2n;
    const u = await updatedAtOf(r, feed, id(phase, mid));
    if (written(u) && u <= closeTs) lo = mid;
    else top = mid - 1n;
  }
  return lo;
}

/** The last written round of an older phase (the proxy's latestRoundData only reads the current one): an
 *  exponential search for a missing round, then a binary search between the last present and that missing one.
 *  Round 1 must exist. */
async function lastWritten(r: Reader, feed: Address, phase: bigint): Promise<bigint> {
  const exists = async (n: bigint) => written(await updatedAtOf(r, feed, id(phase, n)));
  let lo = 1n;
  while (lo < MASK64 / 2n && (await exists(lo * 2n))) lo *= 2n;
  let top = lo * 2n - 1n;
  while (lo < top) {
    const mid = (lo + top + 1n) / 2n;
    if (await exists(mid)) lo = mid;
    else top = mid - 1n;
  }
  return lo;
}

/** The close round's id for `closeTs` (spec §4.1 and §4.2), under the rule SettlementOracle._closeRound applies at
 *  the moment it runs: the last round with updatedAt ≤ closeTs in the current phase P when P's round 1 is at or
 *  before the bell; otherwise (P empty, or its round 1 after the bell) the last such round of phase P − 1. Null when
 *  neither holds one, or the proxy reverts: the day then ends through voidExpired after the settle window. Every
 *  read goes through the proxy; a transport error is thrown, never read as "no round". */
export async function findCloseRound(
  r: Reader,
  feed: Address,
  closeTs: number,
): Promise<bigint | null> {
  const latest = await latestRound(r, feed);
  if (!latest) return null;
  const P = latest.roundId >> 64n;
  const a = latest.roundId & MASK64;
  if (a > 0n) {
    const opening = await updatedAtOf(r, feed, id(P, 1n));
    // No P − 1 hint can pass here: the contract reads P's round 1 with a plain call (a revert reverts settleClose)
    // and refuses P − 1 unless that round is after the bell (0 is not). P itself is not searched: OCR round ids are
    // contiguous from 1, so a phase with rounds whose round 1 is missing is not a feed the rule covers.
    if (!written(opening)) return null;
    if (opening <= closeTs) return id(P, await lastAtOrBefore(r, feed, P, a, closeTs));
  }
  if (P < 2n) return null;
  const p = P - 1n;
  const opening = await updatedAtOf(r, feed, id(p, 1n));
  if (!written(opening) || opening > closeTs) return null;
  return id(p, await lastAtOrBefore(r, feed, p, await lastWritten(r, feed, p), closeTs));
}
