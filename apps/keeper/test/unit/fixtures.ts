import type { Address } from "viem";
import type { PlannerConfig, PlannerMemory } from "../../src/planner.ts";
import type { CloseSnap, DaySnap, MarketSnap, Snapshot } from "../../src/snapshot.ts";

export const T1 = "0x00000000000000000000000000000000000000a1" as Address;
export const T2 = "0x00000000000000000000000000000000000000a2" as Address;
export const KEEPER = "0x00000000000000000000000000000000000000c0" as Address;
export const D = 20782; // Wed 2026-11-25
export const OPEN = 1_795_617_000;
export const CLOSE = 1_795_640_400;
export const ROUND = (1n << 64n) | 10n;

export const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;

export const none = (): CloseSnap => ({ final: false, dayVoid: 0, roundId: 0n, price8: 0n });
export const settled = (): CloseSnap => ({
  final: true,
  dayVoid: 0,
  roundId: ROUND,
  price8: 18_900_000_000n,
});
export const expired = (): CloseSnap => ({ final: true, dayVoid: 6, roundId: 0n, price8: 0n });

/** Seven markets per day (C13): indices 0–5 ABOVE, 6 RANGE. */
export function market(index: number, o: Partial<MarketSnap> = {}): MarketSnap {
  return {
    address: addr(0x1000 + index),
    index,
    kind: index === 6 ? 1 : 0,
    haltTs: CLOSE - 600,
    state: 0,
    feeEscrow: 0n,
    live: true,
    traded: false,
    voidReason: 0,
    claims: [],
    ...o,
  };
}

export function day(o: Partial<DaySnap> = {}): DaySnap {
  return {
    token: T1,
    dayId: D,
    openTs: OPEN,
    closeTs: CLOSE,
    clFeed: addr(0xfeed),
    refPrice8: 18_812_000_000n,
    marketCount: 7,
    markets: Array.from({ length: 7 }, (_, i) => market(i)),
    close: none(),
    ...o,
  };
}

export function snap(o: Partial<Snapshot> = {}): Snapshot {
  return {
    now: OPEN - 3_600,
    blockNumber: 100n,
    keeper: KEEPER,
    balance: 10n ** 18n,
    listingPaused: false,
    tokens: [
      { token: T1, listed: true },
      { token: T2, listed: true },
    ],
    days: [],
    candidates: [],
    unlisted: [],
    pool: {
      tradedLive: 0n,
      maturedQueuePending: false,
      reserved: 0n,
      navInstant: 300_000_000_000n,
      freeCash: 300_000_000_000n,
      queueHead: 0n,
      queued: 0,
    },
    bountyOwed: 0n,
    treasuryOwed: 0n,
    owedWithdrawals: [],
    deferredClaims: [],
    sessions: {
      today: { dayId: D, openTs: OPEN, closeTs: CLOSE },
      tomorrow: { dayId: D + 1, openTs: 0, closeTs: 0 },
    },
    ...o,
  };
}

export const CFG: PlannerConfig = {
  actionDelaySeconds: 0,
  listWaitSeconds: 9_000,
  listEarlyClose: false,
  maxQueueItems: 50,
  claimTraders: true,
  claimChunk: 100,
  bountyClaimMin: 5_000_000n,
};

export const MEM: PlannerMemory = {
  backoffUntil: new Map(),
  treasuryDay: -1,
  firstSeen: new Map(),
};

/** Every market final (Resolved, no fees) and swept: a finished day. */
export function finishedDay(o: Partial<DaySnap> = {}): DaySnap {
  return day({
    close: settled(),
    markets: Array.from({ length: 7 }, (_, i) => market(i, { state: 1, live: false })),
    ...o,
  });
}
