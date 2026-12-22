// The round id the keeper would send with settleClose, for every token-day (M8 spec §6.4, layer 2). The keeper's own search
// runs here, on the feed as the settling block sees it.
import type { settlement } from "@closari/core";
import { findCloseRound, type Reader } from "@closari/keeper/chainlink";
import type { Dataset } from "./types.ts";

/** `roundId` "0": the search found no round that can settle the day. */
export type Hint = { ticker: string; iso: string; roundId: string };

const FEED = "0x0000000000000000000000000000000000000000";

/** The proxy at `ts`. A phase that opened before the dataset has only its opening round and the ones from the dataset's
 *  start: a round between them exists on chain, so it answers as written with the opening round and never as absent. */
export function proxyAt(all: readonly settlement.Round[], ts: number): Reader {
  const rounds = all.filter((r) => r.updatedAt <= ts);
  const phaseOf = (id: bigint) => id >> 64n;
  const answer = (id: bigint) => {
    const written = rounds.find((r) => r.roundId === id);
    if (written) return [id, written.answer, written.startedAt, written.updatedAt] as const;
    const phase = rounds.filter((r) => phaseOf(r.roundId) === phaseOf(id));
    const [opening] = phase;
    const last = phase.at(-1);
    if (!opening || !last || id <= opening.roundId || id >= last.roundId)
      return [id, 0n, 0, 0] as const;
    return [id, opening.answer, opening.startedAt, opening.updatedAt] as const;
  };
  const readContract = async ({
    functionName,
    args,
  }: {
    functionName: string;
    args?: [bigint];
  }) => {
    const id = functionName === "latestRoundData" ? rounds.at(-1)?.roundId : args?.[0];
    const [roundId, price, startedAt, updatedAt] = answer(id ?? 0n);
    return [roundId, price, BigInt(startedAt), BigInt(updatedAt), roundId];
  };
  return { readContract } as unknown as Reader;
}

export async function hints(d: Dataset): Promise<Hint[]> {
  const out: Hint[] = [];
  for (const { ticker } of d.manifest.tickers)
    for (const { iso } of d.tokens[ticker] ?? []) {
      const closeTs = d.sessions.find((s) => s.iso === iso)?.closeTs;
      const settledAt = d.blocks.find((b) => b.iso === iso)?.settlement.ts;
      if (closeTs === undefined || settledAt === undefined)
        throw new Error(`${ticker} ${iso}: no session or no blocks`);
      const id = await findCloseRound(proxyAt(d.rounds[ticker] ?? [], settledAt), FEED, closeTs);
      out.push({ ticker, iso, roundId: String(id ?? 0n) });
    }
  return out;
}
