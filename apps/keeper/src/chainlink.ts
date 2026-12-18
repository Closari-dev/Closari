import type { Address, PublicClient } from "viem";
import { aggregatorAbi } from "./abis.ts";

export type Reader = { readContract: PublicClient["readContract"] };
export type Round = { roundId: bigint; answer: bigint; updatedAt: number };

const MASK64 = (1n << 64n) - 1n;

/** The proxy's latest round, or null when the proxy reverts or has none. */
export async function latestRound(r: Reader, feed: Address): Promise<Round | null> {
  try {
    const [roundId, answer, , updatedAt] = await r.readContract({
      address: feed,
      abi: aggregatorAbi,
      functionName: "latestRoundData",
    });
    return roundId === 0n ? null : { roundId, answer, updatedAt: Number(updatedAt) };
  } catch {
    return null;
  }
}

/** The last round of the current phase with 0 < updatedAt ≤ closeTs, walking back from the latest (Backend §4.1).
 *  Null when there is none in `maxSteps` rounds, when the phase starts after the bell, or when the proxy reverts:
 *  the keeper then passes round id 0 and the oracle decides (M3 §9.3, M4 §3.1). */
export async function findRound(
  r: Reader,
  feed: Address,
  closeTs: number,
  maxSteps = 200,
): Promise<Round | null> {
  const latest = await latestRound(r, feed);
  if (!latest) return null;
  const phase = latest.roundId >> 64n;
  let n = latest.roundId & MASK64;
  for (let i = 0; i < maxSteps && n >= 1n; i++, n--) {
    const rid = (phase << 64n) | n;
    try {
      const [, answer, , updatedAt] = await r.readContract({
        address: feed,
        abi: aggregatorAbi,
        functionName: "getRoundData",
        args: [rid],
      });
      const at = Number(updatedAt);
      if (at !== 0 && at <= closeTs) return { roundId: rid, answer, updatedAt: at };
    } catch {
      // a missing round: keep walking
    }
  }
  return null;
}
