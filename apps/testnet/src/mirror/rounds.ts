// Which rounds of a real Chainlink feed the test network's stand-in still needs. Reads only; mirror.ts writes them.
import type { Address, PublicClient } from "viem";
import { parseAbi } from "viem";

export const feedAbi = parseAbi([
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function getRoundData(uint80 roundId) view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function description() view returns (string)",
]);
export type Reader = Pick<PublicClient, "readContract">;
export type Round = { roundId: bigint; answer: bigint; updatedAt: number };
/** What is written: the real round's answer and time. The stand-in numbers its rounds itself. */
export type Write = { answer: bigint; updatedAt: number };

const MASK64 = (1n << 64n) - 1n;
/** Rounds read in one request while walking back. */
const STEP = 25;
/** A feed writes a round per 0.5% move: far more than two days of a wild market. */
export const BACK_MAX = 500;
/** Rounds written for one feed in one pass; the rest follow in the next pass. */
export const WRITE_MAX = 50;

type Row = readonly [bigint, bigint, bigint, bigint, bigint];
const toRound = ([roundId, answer, , updatedAt]: Row): Round => ({
  roundId,
  answer,
  updatedAt: Number(updatedAt),
});

export async function latestOf(r: Reader, feed: Address): Promise<Round> {
  return toRound(
    await r.readContract({ address: feed, abi: feedAbi, functionName: "latestRoundData" }),
  );
}

const roundAt = async (r: Reader, feed: Address, roundId: bigint): Promise<Round> =>
  toRound(
    await r.readContract({
      address: feed,
      abi: feedAbi,
      functionName: "getRoundData",
      args: [roundId],
    }),
  );

/** The stand-in still holds only the round that DeployLocal wrote, with a price of its own. */
const isUntouched = (mock: Round): boolean => (mock.roundId & MASK64) <= 1n;

/**
 * The rounds to write to the stand-in, oldest to newest, for a real feed whose latest round is `real`.
 *  - Every real round after the stand-in's latest one, walking back within the real feed's current phase, at most
 *    BACK_MAX rounds. Any read that fails throws: a gap in the middle must not look like a complete list.
 *  - Never a round older than the stand-in's latest, and never one after `now`, the local chain's time.
 *  - When the real feed has nothing newer, a stand-in with a made-up price gets the real one, stamped `now` (the real
 *    round's own time lies before the stand-in's latest). Made up is the deploy's own round, or, with `start`, whatever
 *    is there: the mirror never wrote on this chain, so the keeper's mock mode did. Otherwise a price that differs is
 *    left alone: it is newer, and the node that was asked is behind.
 */
export async function missingRounds(
  r: Reader,
  feed: Address,
  real: Round,
  mock: Round,
  now: number,
  start = false,
): Promise<Write[]> {
  if (real.updatedAt <= mock.updatedAt) {
    const replace =
      (start || isUntouched(mock)) &&
      real.answer > 0n &&
      real.updatedAt > 0 &&
      real.answer !== mock.answer &&
      now > mock.updatedAt;
    return replace ? [{ answer: real.answer, updatedAt: now }] : [];
  }
  const newer = [real];
  let n = real.roundId & MASK64;
  const phase = real.roundId >> 64n;
  while (n > 1n && newer.length < BACK_MAX) {
    const ids: bigint[] = [];
    while (n > 1n && ids.length < STEP) ids.push((phase << 64n) | --n);
    const rows = await Promise.all(ids.map((id) => roundAt(r, feed, id)));
    // Newest to oldest: the walk ends at the round the stand-in has (or at one that was never written).
    const end = rows.findIndex((x) => x.updatedAt <= mock.updatedAt);
    newer.push(...(end < 0 ? rows : rows.slice(0, end)));
    if (end >= 0) break;
  }
  return newer
    .slice(0, BACK_MAX)
    .reverse()
    .filter((x) => x.updatedAt <= now)
    .slice(0, WRITE_MAX)
    .map(({ answer, updatedAt }) => ({ answer, updatedAt }));
}
