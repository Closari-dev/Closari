// Variants of settlement.json for the settlement page's tests: an expired day, a day that a guard voided, one that the
// record calls paused, one whose markets still trade, a record that fails a check, a malformed one and an incomplete one,
// each with the verification core gives it (as the indexer stores it), and a client
// that answers a record's Chainlink feed.
import { proof } from "@closari/core";
import type { PublicClient } from "viem";
import type { Settlement, Verification } from "../../src/live/api/types.ts";
import fixture from "./settlement.json" with { type: "json" };

const WAD = 10n ** 18n;

/** NVDA on 2026-11-25, settled at a price; level 1 on the API. */
export const settledRecord = (): Settlement => structuredClone(fixture) as unknown as Settlement;

/** Verifies the record as the indexer does and stores the result in it. */
export async function verified(b: Settlement, reader?: proof.ChainReader): Promise<Settlement> {
  const v = await proof.verifyBundle(b, reader);
  const verification: Verification = {
    level: v.level,
    ok: v.ok,
    checks: v.checks,
    notes: v.notes,
    recomputeOk: v.recomputeOk,
    verifier: v.verifier,
    rpc: v.rpc,
    verifiedAtBlock: v.verifiedAtBlock,
  };
  return {
    ...b,
    markets: b.markets.map((m, i) => ({ ...m, recomputed: v.markets[i] ?? null })),
    verification,
  };
}

function voidMarkets(
  b: Settlement,
  voidReason: "NO_PRICE" | "STALE" | "BAD_PRICE" | "ORACLE_PAUSED",
): void {
  b.markets = b.markets.map((m) => {
    const n = BigInt(m.edges8.length + 1);
    return {
      ...m,
      state: "VOIDED",
      winner: null,
      voidReason,
      voidPricesWad: Array.from({ length: Number(n) }, () => (WAD / n).toString()),
      settlePrice8: null,
      recomputed: null,
    };
  });
}

/** Nobody settled the close within the window: no round, and every market voids. */
export function expiredRecord(): Promise<Settlement> {
  const b = settledRecord();
  b.close = {
    ...b.close,
    finalKind: "expired",
    dayVoid: "NO_PRICE",
    price8: "0",
    round: null,
    after: null,
    guards: null,
    latestRoundIdAtSettle: null,
    settler: null,
  };
  voidMarkets(b, "NO_PRICE");
  return verified(b);
}

/** The close round was found, 25 hours old at the bell: the stale guard refused it and every market voids. */
export function refusedRecord(): Promise<Settlement> {
  const b = settledRecord();
  const { round, guards } = b.close;
  if (!round || !guards) throw new Error("the fixture has a close round and guards");
  const ageSec = 90_000;
  b.close = {
    ...b.close,
    dayVoid: "STALE",
    round: {
      ...round,
      startedAt: b.closeTs - ageSec - 12,
      updatedAt: b.closeTs - ageSec,
      ageAtBellSec: ageSec,
    },
    guards: { ...guards, ageSec },
  };
  voidMarkets(b, "STALE");
  return verified(b);
}

/** The priced day relabelled as paused, with its markets voided: nothing below level 3 can tell. */
export function pausedRecord(): Settlement {
  const b = settledRecord();
  if (!b.close.guards) throw new Error("the fixture has guards");
  b.close = {
    ...b.close,
    dayVoid: "ORACLE_PAUSED",
    guards: { ...b.close.guards, oraclePaused: true },
  };
  voidMarkets(b, "ORACLE_PAUSED");
  return b;
}

/** Between settleClose and settleMarkets: the close is final, and every market still trades. */
export function tradingRecord(): Promise<Settlement> {
  const b = settledRecord();
  b.markets = b.markets.map((m) => ({
    ...m,
    state: "TRADING",
    winner: null,
    voidReason: null,
    voidPricesWad: [],
    settlePrice8: null,
    recomputed: null,
  }));
  return verified(b);
}

/** What the indexer stores for a day whose record it cannot build (apps/indexer proofs/bundle.ts storeIncomplete). */
export function incompleteRecord(): Settlement {
  const { token, ticker, dayId, date, summary, verification } = settledRecord();
  const reason = "no DayListed row is indexed for the day";
  return {
    incomplete: true,
    reason,
    token,
    ticker,
    dayId,
    date,
    summary: { ...summary, level: 0, verifyOk: false, recomputeOk: null },
    verification: {
      ...verification,
      level: 0,
      ok: false,
      checks: { "bundle.complete": false },
      notes: [`bundle: incomplete, ${reason}`],
      recomputeOk: null,
    },
  } as unknown as Settlement;
}

/** The close round's answer was zero: the day is void, and the stored price is 0. */
export function badPriceRecord(): Promise<Settlement> {
  const b = settledRecord();
  const { round, guards } = b.close;
  if (!round || !guards) throw new Error("the fixture has a close round and guards");
  b.close = {
    ...b.close,
    dayVoid: "BAD_PRICE",
    price8: "0",
    round: { ...round, answer: "0" },
    guards: { ...guards, answerOk: false, jumpRatio: "0.0000" },
  };
  voidMarkets(b, "BAD_PRICE");
  return verified(b);
}

/** A close price one unit off its round's answer: the price check and the recompute fail. */
export function failedRecord(): Promise<Settlement> {
  const b = settledRecord();
  b.close.price8 = (BigInt(b.close.price8) + 1n).toString();
  return verified(b);
}

/** A record the verifier refuses to read (a tie band no market can have): nothing is recomputed. */
export function malformedRecord(): Promise<Settlement> {
  const b = settledRecord();
  b.tieBandBps = 500;
  return verified(b);
}

type Tuple = readonly [bigint, bigint, bigint, bigint, bigint];

/** A client that answers a record's feed from a table of rounds, as core's viemChainReader reads it (viem's decoded
 *  tuples). An unknown round answers zeros, as an OCR aggregator does. */
export function fakeClient(
  b: Settlement,
  o: {
    code?: string;
    fail?: boolean;
    nextAt?: number;
    readsFail?: boolean;
    nextFails?: boolean;
    /** The latest block (default: past the settlement block). */
    head?: bigint;
    headFails?: boolean;
    /** Each market's opening prices on the chain, by address; a market that is missing cannot be read. */
    openings?: Record<string, bigint[]>;
  } = {},
): PublicClient {
  const r = b.close.round;
  const after = b.close.after;
  if (!r || after?.kind !== "next")
    throw new Error("the fixture has a close round and a next round");
  const nextAt = BigInt(o.nextAt ?? after.updatedAt);
  const rounds = new Map<bigint, Tuple>([
    [
      BigInt(r.roundId),
      [
        BigInt(r.roundId),
        BigInt(r.answer),
        BigInt(r.startedAt),
        BigInt(r.updatedAt),
        BigInt(r.roundId),
      ],
    ],
    [
      BigInt(after.roundId),
      [BigInt(after.roundId), BigInt(r.answer), nextAt, nextAt, BigInt(after.roundId)],
    ],
  ]);
  const latest = BigInt(after.roundId);
  const down = () => new Error("fetch failed: https://rpc.example.test/key-123");
  return {
    getCode: async () => {
      if (o.fail) throw new Error("network down");
      return o.code ?? "0x6080";
    },
    getBlockNumber: async () => {
      if (o.headFails) throw down();
      return o.head ?? 1_300n;
    },
    readContract: async (c: {
      address: string;
      functionName: string;
      args?: readonly unknown[];
    }) => {
      if (c.functionName === "config") {
        const priorWad = o.openings?.[c.address];
        if (!priorWad) throw down();
        return { priorWad };
      }
      // A transport failure (not a revert): core's reader rethrows it and the verifier leaves the check unrun.
      if (o.readsFail) throw down();
      if (c.functionName === "latestRoundData") return rounds.get(latest);
      const id = c.args?.[0] as bigint;
      if (o.nextFails && id === latest) throw down();
      return rounds.get(id) ?? ([id, 0n, 0n, 0n, id] as const);
    },
  } as unknown as PublicClient;
}
