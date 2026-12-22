// Writes the shared test vectors the Solidity tests read. Re-run after changing a reference.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COVERED_FROM, COVERED_TO, sessionsBetween } from "../src/calendar/nyse.ts";
import {
  closeGuards,
  closeRule,
  type GuardInput,
  INT64_MAX,
  listingReference,
  rangeBucketNarrow,
  roundIdOf,
  tieZone,
  VoidReason,
} from "../src/settlement/index.ts";
import { LAUNCH_EDGE_BPS, LAUNCH_STRIKE_BPS, positional } from "../src/strikes/strikes.ts";

const VECTORS = join(import.meta.dir, "..", "..", "..", "contracts", "test", "vectors");
mkdirSync(VECTORS, { recursive: true });

const num = (x: bigint): number => {
  if (x > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`unsafe JSON number ${x}`);
  return Number(x);
};

// Reference prices: the launch tokens' Chainlink answers read on 2026-11-21, plus the Overview examples.
const REFS: Record<string, bigint> = {
  NVDA: 13_000_000_000n,
  TSLA: 35_000_000_000n,
  SPY: 69_940_000_000n,
  QQQ: 61_720_000_000n,
  AAPL: 34_455_000_000n,
  META: 56_731_000_000n,
  MSFT: 49_015_000_000n,
  AMZN: 25_061_000_000n,
  GOOGL: 27_078_000_000n,
  AMD: 43_958_000_000n,
  PLTR: 14_612_000_000n,
  MU: 60_835_000_000n,
  NVDA_EXAMPLE: 18_812_000_000n,
  TSLA_EXAMPLE: 40_000_000_000n,
};
const TICKS = [10_000_000n, 50_000_000n, 100_000_000n]; // $0.10, $0.50, $1.00

type Case = { name: string; ref8: number; tick8: number; bps: number[]; expected: number[] };
const cases: Case[] = [];
const add = (name: string, ref8: bigint, tick8: bigint, bps: readonly number[]) =>
  cases.push({
    name,
    ref8: num(ref8),
    tick8: num(tick8),
    bps: [...bps],
    expected: positional(ref8, bps, tick8).map(num),
  });

for (const [t, ref] of Object.entries(REFS)) {
  for (const tick of TICKS) {
    add(`${t}/above/${tick}`, ref, tick, LAUNCH_STRIKE_BPS);
    add(`${t}/range/${tick}`, ref, tick, LAUNCH_EDGE_BPS);
  }
}
add("halfUp", 10_000_000_000n, 50_000_000n, [-25, 25]);
add("collapse", 100_000_000n, 50_000_000n, LAUNCH_STRIKE_BPS);
add("allZero", 10_000_000n, 50_000_000n, LAUNCH_STRIKE_BPS);
add("extremes", 9_999_999_999n, 1_000_000n, [-9_999, -5_000, 0, 5_000, 9_999]);

writeFileSync(
  join(VECTORS, "strikes.json"),
  `${JSON.stringify({ count: cases.length, cases }, null, 2)}\n`,
);
console.log(`strikes.json: ${cases.length} cases`);

const sessions = sessionsBetween(COVERED_FROM, COVERED_TO);
writeFileSync(
  join(VECTORS, "calendar.json"),
  `${JSON.stringify(
    {
      count: sessions.length,
      dayIds: sessions.map((s) => s.dayId),
      openTs: sessions.map((s) => s.openTs),
      closeTs: sessions.map((s) => s.closeTs),
    },
    null,
    2,
  )}\n`,
);
console.log(`calendar.json: ${sessions.length} sessions`);

// Shared settlement vectors (Chainlink settlement spec §11.2): read by packages/core/test/settlement-vectors.test.ts
// and contracts/test/SettlementVectors.t.sol. Values above 2^53 are decimal strings; Foundry coerces them.
const C = 1_795_640_400; // Wed 2026-11-25 16:00 ET
type RoundIn = [phase: number, n: number, updatedAt: number];
const closeCases: {
  name: string;
  currentPhase: number;
  oldAggregatorReverts?: boolean;
  rounds: RoundIn[];
}[] = [
  {
    name: "latest round of the current phase",
    currentPhase: 1,
    rounds: [
      [1, 1, C - 3_000],
      [1, 2, C - 600],
      [1, 3, C - 60],
    ],
  },
  {
    name: "middle round: the next one is after the bell",
    currentPhase: 1,
    rounds: [
      [1, 1, C - 600],
      [1, 2, C - 60],
      [1, 3, C + 30],
    ],
  },
  {
    name: "a round written at the bell counts",
    currentPhase: 1,
    rounds: [
      [1, 1, C - 60],
      [1, 2, C],
      [1, 3, C + 5],
    ],
  },
  {
    name: "equal updatedAt: the later round",
    currentPhase: 1,
    rounds: [
      [1, 1, C - 60],
      [1, 2, C - 60],
      [1, 3, C + 5],
    ],
  },
  { name: "a stale round is still the close round", currentPhase: 1, rounds: [[1, 1, C - 90_000]] },
  {
    name: "phase change after the bell",
    currentPhase: 2,
    rounds: [
      [1, 1, C - 100],
      [1, 2, C - 50],
      [1, 3, C + 5],
      [2, 1, C + 10],
    ],
  },
  {
    name: "current phase empty",
    currentPhase: 2,
    rounds: [
      [1, 1, C - 900],
      [1, 2, C - 30],
    ],
  },
  {
    name: "current phase empty, the old aggregator reverts for unknown rounds",
    currentPhase: 2,
    oldAggregatorReverts: true,
    rounds: [
      [1, 1, C - 900],
      [1, 2, C - 30],
    ],
  },
  {
    name: "phase change before the bell: the current phase governs",
    currentPhase: 2,
    rounds: [
      [1, 1, C - 900],
      [1, 2, C - 600],
      [2, 1, C - 300],
      [2, 2, C + 60],
    ],
  },
  {
    name: "nothing written before the bell",
    currentPhase: 1,
    rounds: [
      [1, 1, C + 5],
      [1, 2, C + 60],
    ],
  },
  {
    name: "two phase changes after the bell: out of reach",
    currentPhase: 3,
    rounds: [
      [1, 1, C - 100],
      [2, 1, C + 10],
      [3, 1, C + 20],
    ],
  },
];
const closeRule_ = closeCases.map((k) => {
  const rounds = k.rounds.map(([p, n, at]) => ({
    roundId: roundIdOf(BigInt(p), BigInt(n)),
    answer: 18_812_000_000n + BigInt(n),
    startedAt: at,
    updatedAt: at,
  }));
  return {
    name: k.name,
    closeTs: C,
    currentPhase: k.currentPhase,
    oldAggregatorReverts: k.oldAggregatorReverts ?? false,
    roundCount: rounds.length,
    rounds: rounds.map((r) => ({
      roundId: r.roundId.toString(),
      answer: r.answer.toString(),
      updatedAt: r.updatedAt,
    })),
    expected: (closeRule(rounds, C, BigInt(k.currentPhase))?.roundId ?? 0n).toString(),
  };
});

const G = (name: string, o: Partial<GuardInput>) => {
  const g: GuardInput = {
    corpAction: false,
    oraclePaused: false,
    answer: 10_000_000_000n,
    updatedAt: C - 60,
    closeTs: C,
    refPrice8: 10_000_000_000n,
    ...o,
  };
  return {
    name,
    ...g,
    answer: g.answer.toString(),
    refPrice8: g.refPrice8.toString(),
    expected: closeGuards(g),
  };
};
const guards = [
  G("clean", {}),
  G("corporate action before everything", { corpAction: true, oraclePaused: true, answer: 0n }),
  G("pause before the price checks", { oraclePaused: true, answer: 0n }),
  G("zero answer", { answer: 0n }),
  G("negative answer", { answer: -1n }),
  G("answer above int64", { answer: INT64_MAX + 1n }),
  G("bad price before staleness", { answer: 0n, updatedAt: C - 90_000 }),
  G("age at the limit", { updatedAt: C - 87_300 }),
  G("age one second over", { updatedAt: C - 87_301 }),
  G("staleness before the jump", { updatedAt: C - 87_301, answer: 30_000_000_000n }),
  G("half the reference", { answer: 5_000_000_000n }),
  G("just under half", { answer: 4_999_999_999n }),
  G("twice the reference", { answer: 20_000_000_000n }),
  G("just over twice", { answer: 20_000_000_001n }),
  G("mis-scaled by 1e8", { answer: 10n ** 18n }),
];
if (guards[0]?.expected !== VoidReason.NONE)
  throw new Error("guard vectors: the clean case must pass");

const T = (name: string, s: bigint, edge: bigint, band: number) => ({
  name,
  s: s.toString(),
  edge: edge.toString(),
  band,
  expected: tieZone(s, edge, band),
});
const S100 = 10_000_000_000n;
const tie = [
  T("upper boundary, 50 bps", S100, 10_050_000_000n, 50),
  T("just above the upper boundary", S100, 10_050_000_001n, 50),
  T("lower boundary, 50 bps", S100, 9_950_000_000n, 50),
  T("just below the lower boundary", S100, 9_949_999_999n, 50),
  T("edge equals the price", S100, S100, 50),
  T("upper boundary, 25 bps", S100, 10_025_000_000n, 25),
  T("just above, 25 bps", S100, 10_025_000_001n, 25),
  T("lower boundary, 200 bps", S100, 9_800_000_000n, 200),
  T("just below, 200 bps", S100, 9_799_999_999n, 200),
  T("NVDA on the 191.00 strike's band", 19_150_000_000n, 19_100_000_000n, 50),
];

const N = (name: string, edges: bigint[], band: number) => ({
  name,
  edges: edges.map(String),
  band,
  expected: rangeBucketNarrow(edges, band),
});
const narrow = [
  N("launch template on NVDA", [18_550_000_000n, 19_100_000_000n], 50),
  N("1.4% bucket, 50 bps band", [10_000_000_000n, 10_140_000_000n], 50),
  N("1.6% bucket, 50 bps band", [10_000_000_000n, 10_160_000_000n], 50),
  N("exactly three bands", [9_850_000_000n, 10_000_000_000n], 50),
  N("one edge: no inner bucket", [10_000_000_000n], 50),
  N("the second bucket is narrow", [9_000_000_000n, 10_000_000_000n, 10_100_000_000n], 50),
];

const LR = (
  name: string,
  answer: bigint,
  updatedAt: number,
  prevClose8: bigint | null = null,
  tickPrice8 = 50_000_000n,
) => ({
  name,
  answer: answer.toString(),
  updatedAt,
  now: C,
  tickPrice8: tickPrice8.toString(),
  prevClose8: (prevClose8 ?? 0n).toString(), // 0: the day before was not listed or is void
  expected: listingReference({ answer, updatedAt, now: C, tickPrice8, prevClose8 }) ?? "ok",
});
const reference = [
  LR("fresh answer", 18_812_000_000n, C - 60),
  LR("zero answer", 0n, C - 60),
  LR("answer above int64", INT64_MAX + 1n, C - 60),
  LR("written after now", 18_812_000_000n, C + 1),
  LR("age at the limit", 18_812_000_000n, C - 87_300),
  LR("age one second over", 18_812_000_000n, C - 87_301),
  LR("below 20 ticks", 999_999_999n, C - 60),
  LR("at 20 ticks", 1_000_000_000n, C - 60),
  LR("at 1,000,000 ticks", 50_000_000_000_000n, C - 60),
  LR("above 1,000,000 ticks", 50_000_000_000_001n, C - 60),
  LR("moved from the previous close", 17_871_400_000n, C - 60, 18_812_000_000n),
  LR("half an even previous close", 9_500_000_000n, C - 60, 19_000_000_000n),
  LR("half an odd previous close, rounded up", 9_500_000_001n, C - 60, 19_000_000_001n),
  LR("under half the previous close", 9_500_000_000n, C - 60, 19_000_000_001n),
  LR("twice the previous close", 38_000_000_002n, C - 60, 19_000_000_001n),
  LR("over twice the previous close", 38_000_000_003n, C - 60, 19_000_000_001n),
  LR("stale answer before the previous close", 38_000_000_003n, C - 87_301, 19_000_000_001n),
];

writeFileSync(
  join(VECTORS, "settlement.json"),
  `${JSON.stringify(
    {
      closeRuleCount: closeRule_.length,
      closeRule: closeRule_,
      guardsCount: guards.length,
      guards,
      tieCount: tie.length,
      tie,
      narrowCount: narrow.length,
      narrow,
      referenceCount: reference.length,
      reference,
    },
    null,
    2,
  )}\n`,
);
console.log(
  `settlement.json: ${closeRule_.length} close-rule, ${guards.length} guard, ${tie.length} tie cases`,
);
