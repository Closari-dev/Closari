import type { proof } from "@closari/core";
import type { Address } from "viem";
import { A } from "./logs.ts";

/** The scenario day's feed and rounds (scenario.ts reads these; kept here so ctx.ts can default to them). */
export const FEED = A(0xc1);
export const CLOSE_TS = 1_795_640_400; // Wed 2026-11-25 16:00 ET
export const CLOSE_PRICE8 = 19_000_000_000n;
export const CLOSE_ROUND = (1n << 64n) | 7n;
export const NEXT_ROUND = (1n << 64n) | 8n;
const E18 = 10n ** 18n;

export type EvidenceState = {
  /** `${feed lower-case}|${roundId}` → the round. */
  rounds: Map<string, proof.RoundData>;
  tokens: Map<Address, proof.TokenState>;
  /** Round ids whose read throws (an RPC error). */
  fail: Set<bigint>;
  calls: string[];
};

/** A ChainReader with no RPC: unknown rounds answer zeros, as an OCR aggregator does. */
export function stubEvidence(
  archive = false,
  over: Partial<EvidenceState> = {},
): proof.ChainReader & { state: EvidenceState } {
  const s: EvidenceState = {
    rounds: new Map(),
    tokens: new Map(),
    fail: new Set(),
    calls: [],
    ...over,
  };
  const key = (feed: Address, id: bigint) => `${feed.toLowerCase()}|${id}`;
  return {
    state: s,
    archive,
    async getRoundData(feed, roundId, block) {
      s.calls.push(`round:${roundId}:${block ?? "latest"}`);
      if (s.fail.has(roundId)) throw new Error("rpc timeout");
      return (
        s.rounds.get(key(feed, roundId)) ?? { roundId, answer: 0n, startedAt: 0, updatedAt: 0 }
      );
    },
    async latestRoundData(feed, block) {
      s.calls.push(`latest:${block ?? "latest"}`);
      const mine = [...s.rounds.entries()].filter(([k]) => k.startsWith(`${feed.toLowerCase()}|`));
      const top = mine.map(([, r]) => r).sort((a, b) => (a.roundId < b.roundId ? 1 : -1))[0];
      return top ?? null;
    },
    async tokenState(token, block) {
      s.calls.push(`token:${token}:${block}`);
      return (
        s.tokens.get(token) ?? {
          uiMultiplier: E18,
          newUIMultiplier: E18,
          effectiveAt: 0n,
          oraclePaused: false,
        }
      );
    },
    blockNumber: async () => 40n,
  };
}

/** The scenario's feed: the close round 30 s before the bell, and the next round 120 s after it. */
export function scenarioEvidence(archive = false): ReturnType<typeof stubEvidence> {
  const e = stubEvidence(archive);
  e.state.rounds.set(`${FEED.toLowerCase()}|${CLOSE_ROUND}`, {
    roundId: CLOSE_ROUND,
    answer: CLOSE_PRICE8,
    startedAt: CLOSE_TS - 42,
    updatedAt: CLOSE_TS - 30,
  });
  e.state.rounds.set(`${FEED.toLowerCase()}|${NEXT_ROUND}`, {
    roundId: NEXT_ROUND,
    answer: 19_095_000_000n,
    startedAt: CLOSE_TS + 108,
    updatedAt: CLOSE_TS + 120,
  });
  return e;
}
