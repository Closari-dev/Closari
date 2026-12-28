// Round-evidence bundles and a stub chain reader for tests (core, indexer, API, MCP, site). Made-up test values.
import type { Address, Hex } from "viem";
import { proof, settlement } from "../src/index.ts";

export const TOKEN = "0x00000000000000000000000000000000000000a1" as Address;
export const FEED = "0x00000000000000000000000000000000000000c1" as Address;
export const SETTLER = "0x00000000000000000000000000000000000000c0" as Address;
export const DAY_ID = 20782; // Wed 2026-11-25
export const DATE = "2026-11-25";
export const CLOSE_TS = 1_795_640_400; // 16:00 ET
export const CREATED_TS = CLOSE_TS - 30_000;
export const REF8 = 18_812_000_000n;
export const SNAPSHOT = 10n ** 18n;
export const BAND = 50;
/** On the 191.00 strike's band: market 3 and the RANGE market void TIE_ZONE, the rest resolve. */
export const PRICE8 = 19_150_000_000n;
export const ROUND_ID = settlement.roundIdOf(1n, 10n);
export const NEXT_ID = settlement.roundIdOf(1n, 11n);
export const FINAL_BLOCK = 1_234;
export const STRIKES8 = [
  17_850_000_000n,
  18_250_000_000n,
  18_550_000_000n,
  19_100_000_000n,
  19_400_000_000n,
  19_750_000_000n,
];
export const EDGES8 = [18_550_000_000n, 19_100_000_000n];
const TX = `0x${"ab".repeat(32)}` as Hex;
const marketAt = (i: number): Address =>
  `0x${(0x1000 + i).toString(16).padStart(40, "0")}` as Address;

function marketsFor(close: settlement.CloseResult): proof.BundleMarket[] {
  const specs: { kind: "ABOVE" | "RANGE"; edges: bigint[] }[] = [
    ...STRIKES8.map((e) => ({ kind: "ABOVE" as const, edges: [e] })),
    { kind: "RANGE", edges: EDGES8 },
  ];
  return specs.map((s, i) => {
    const o = settlement.marketOutcome(s.kind, s.edges, close, BAND);
    const n = s.kind === "ABOVE" ? 2 : 3;
    return {
      address: marketAt(i),
      kind: s.kind,
      edges8: s.edges.map(String),
      tieZones8: s.edges.map(
        (e) => settlement.tieZoneBounds(e, BAND).map(String) as [string, string],
      ),
      state: o.state,
      winner: o.winner,
      voidReason: o.voidReason,
      voidPricesWad:
        o.state === "VOIDED"
          ? Array.from({ length: n }, () => (10n ** 18n / BigInt(n)).toString())
          : [],
      settlePrice8: o.state === "RESOLVED" ? close.price8.toString() : null,
      recomputed: null,
    };
  });
}

/** NVDA on 2026-11-25, settled from round (1, 10) at 15:59:00; round (1, 11) followed at 16:00:40. */
export function settledBundle(): proof.Bundle {
  return {
    token: TOKEN,
    ticker: "NVDA",
    dayId: DAY_ID,
    date: DATE,
    clFeed: FEED,
    createdTs: CREATED_TS,
    multiplierSnapshot: SNAPSHOT.toString(),
    refPrice8: REF8.toString(),
    refRoundId: "0",
    tieBandBps: BAND,
    closeTs: CLOSE_TS,
    close: {
      final: true,
      dayVoid: "NONE",
      price8: PRICE8.toString(),
      finalKind: "settled",
      finalTx: TX,
      finalBlock: FINAL_BLOCK,
      settler: SETTLER,
      round: {
        roundId: ROUND_ID.toString(),
        phase: 1,
        answer: PRICE8.toString(),
        startedAt: CLOSE_TS - 72,
        updatedAt: CLOSE_TS - 60,
        ageAtBellSec: 60,
      },
      after: { kind: "next", roundId: NEXT_ID.toString(), updatedAt: CLOSE_TS + 40 },
      latestRoundIdAtSettle: NEXT_ID.toString(),
      guards: {
        corpAction: false,
        oraclePaused: false,
        answerOk: true,
        ageSec: 60,
        staleMaxSec: settlement.CL_STALE_MAX,
        jumpRatio: proof.jumpRatio(PRICE8, REF8),
        refPrice8: REF8.toString(),
      },
    },
    markets: marketsFor({ price8: PRICE8, dayVoid: settlement.VoidReason.NONE }),
    verification: null,
  };
}

/** The same day ended by voidExpired: no round, every market NO_PRICE. */
export function expiredBundle(): proof.Bundle {
  return {
    ...settledBundle(),
    close: {
      final: true,
      dayVoid: "NO_PRICE",
      price8: "0",
      finalKind: "expired",
      finalTx: TX,
      finalBlock: FINAL_BLOCK,
      settler: null,
      round: null,
      after: null,
      latestRoundIdAtSettle: null,
      guards: null,
    },
    markets: marketsFor({ price8: 0n, dayVoid: settlement.VoidReason.NO_PRICE }),
  };
}

export type StubOptions = {
  /** The market contracts: as the record has them, with these differences. Without it the reader does not read markets. */
  markets?: Partial<proof.MarketOnChain> | null | "broken";
  archive?: boolean;
  /** Overrides by decimal round id; null makes that read revert (absent). */
  rounds?: Record<string, proof.RoundData | null>;
  /** Decimal round ids whose read throws (a failed RPC call, not a revert). */
  throwing?: string[];
  /** latestRoundData (current and at the settlement block). */
  latest?: proof.RoundData;
  /** latestRoundData at blocks before the settlement block (default: as `latest`). */
  latestBefore?: proof.RoundData;
  token?: Partial<proof.TokenState>;
  /** Token state at blocks before the settlement block (default: as `token`). */
  tokenBefore?: Partial<proof.TokenState>;
  block?: bigint;
  /** Every read throws (a broken RPC). */
  broken?: boolean;
};

/** A chain that agrees with the bundle; unknown rounds answer zeros, as an OCR aggregator does. */
export function stubReader(b: proof.Bundle, o: StubOptions = {}): proof.ChainReader {
  const rounds = new Map<string, proof.RoundData | null>();
  const r = b.close.round;
  if (r)
    rounds.set(r.roundId, {
      roundId: BigInt(r.roundId),
      answer: BigInt(r.answer),
      startedAt: r.startedAt,
      updatedAt: r.updatedAt,
    });
  const a = b.close.after;
  if (a?.kind === "next")
    rounds.set(a.roundId, {
      roundId: BigInt(a.roundId),
      answer: BigInt(r?.answer ?? "0"),
      startedAt: a.updatedAt,
      updatedAt: a.updatedAt,
    });
  if (a?.kind === "phaseEnd" && a.nextPhaseFirst)
    rounds.set(a.nextPhaseFirst.roundId, {
      roundId: BigInt(a.nextPhaseFirst.roundId),
      answer: BigInt(r?.answer ?? "0"),
      startedAt: a.nextPhaseFirst.updatedAt,
      updatedAt: a.nextPhaseFirst.updatedAt,
    });
  for (const [k, v] of Object.entries(o.rounds ?? {})) rounds.set(k, v);
  const latestId = BigInt(b.close.latestRoundIdAtSettle ?? "0");
  const zero = (roundId: bigint): proof.RoundData => ({
    roundId,
    answer: 0n,
    startedAt: 0,
    updatedAt: 0,
  });
  const latest = o.latest ?? rounds.get(latestId.toString()) ?? zero(latestId);
  const fail = () => {
    if (o.broken) throw new Error("rpc down");
  };
  const earlier = (block?: bigint) =>
    block !== undefined && b.close.finalBlock !== null && block < BigInt(b.close.finalBlock);
  return {
    archive: o.archive ?? false,
    async getRoundData(_feed, roundId) {
      fail();
      const k = roundId.toString();
      if (o.throwing?.includes(k)) throw new Error("HTTP request failed: 429");
      return rounds.has(k) ? (rounds.get(k) ?? null) : zero(roundId);
    },
    async latestRoundData(_feed, block) {
      fail();
      return earlier(block) ? (o.latestBefore ?? latest) : latest;
    },
    async tokenState(_token, block) {
      fail();
      const s = BigInt(b.multiplierSnapshot);
      return {
        uiMultiplier: s,
        newUIMultiplier: s,
        effectiveAt: 0n,
        oraclePaused: false,
        ...(earlier(block) ? (o.tokenBefore ?? o.token) : o.token),
      };
    },
    async blockNumber() {
      fail();
      return o.block ?? 2_000n;
    },
    ...(o.markets === undefined
      ? {}
      : {
          async marketState(address: Address): Promise<proof.MarketOnChain | null> {
            if (o.markets === "broken") throw new Error("HTTP request failed: 429");
            const m = b.markets.find((x) => x.address === address);
            if (!m || o.markets === null) return null;
            return {
              ...{ token: b.token, dayId: b.dayId, kind: m.kind, edges8: m.edges8.map(BigInt) },
              ...{ state: m.state, winner: m.winner ?? 0, voidReason: m.voidReason ?? "NONE" },
              ...o.markets,
            };
          },
        }),
  };
}

/** The same day and round, with the record saying that the feed was paused: every market voids. */
export function pausedBundle(): proof.Bundle {
  const b = settledBundle();
  b.close.dayVoid = "ORACLE_PAUSED";
  b.close.guards = { ...(b.close.guards as proof.Guards), oraclePaused: true };
  b.markets = marketsFor({ price8: PRICE8, dayVoid: settlement.VoidReason.ORACLE_PAUSED });
  return b;
}

/** The same day voided CORP_ACTION: the price is still stored, every market voids, and the pause was never read. */
export function corpActionBundle(): proof.Bundle {
  const b = settledBundle();
  b.close.dayVoid = "CORP_ACTION";
  b.close.guards = { ...(b.close.guards as proof.Guards), corpAction: true, oraclePaused: null };
  b.markets = marketsFor({ price8: PRICE8, dayVoid: settlement.VoidReason.CORP_ACTION });
  return b;
}
