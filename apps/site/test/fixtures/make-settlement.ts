// Writes settlement.json: a level-1 Chainlink round-evidence bundle for NVDA on 2026-11-25 (one ABOVE and one RANGE
// market; the close round written 10 minutes before the bell and the round after it 15 minutes after), with
// `verification` from core's verifyBundle, as settlements.get serves it: core's Bundle plus the indexer's summary.
// Run: bun apps/site/test/fixtures/make-settlement.ts
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { proof, settlement } from "@closari/core";
import { type Address, getAddress, type Hex, keccak256, toHex } from "viem";
import type { Settlement } from "../../src/live/api/types.ts";

const here = dirname(fileURLToPath(import.meta.url));
const id = (label: string): Hex => keccak256(toHex(`closari-fixture:${label}`));
const addr = (label: string): Address => getAddress(`0x${id(label).slice(26)}`);

const CLOSE = 1_795_640_400; // 2026-11-25 16:00 ET
const ROUND = (1n << 64n) | 42n; // phase 1, aggregator round 42
const ANSWER = 19_014_725_000n; // $190.14725, token terms
const REF = 18_850_000_000n; // the day's listing reference
const WAD = 1_000_775_000_000_000_000n; // NVDA's multiplier snapshot
const BAND = 50;

const market = (
  label: string,
  kind: "ABOVE" | "RANGE",
  edges: bigint[],
  winner: number,
): proof.BundleMarket => ({
  address: addr(label),
  kind,
  edges8: edges.map(String),
  tieZones8: edges.map((e) => {
    const [lo, hi] = settlement.tieZoneBounds(e, BAND);
    return [lo.toString(), hi.toString()] as [string, string];
  }),
  state: "RESOLVED",
  winner,
  voidReason: null,
  voidPricesWad: [],
  settlePrice8: ANSWER.toString(),
  recomputed: null,
});

const bundle: proof.Bundle = {
  token: addr("token-nvda"),
  ticker: "NVDA",
  dayId: 20782,
  date: "2026-11-25",
  createdTs: CLOSE - 32_400,
  clFeed: addr("chainlink-nvda"),
  multiplierSnapshot: WAD.toString(),
  refPrice8: REF.toString(),
  refRoundId: "0",
  tieBandBps: BAND,
  closeTs: CLOSE,
  close: {
    final: true,
    dayVoid: "NONE",
    price8: ANSWER.toString(),
    finalKind: "settled",
    finalTx: id("settle-close"),
    finalBlock: 1190,
    settler: addr("keeper"),
    round: {
      roundId: ROUND.toString(),
      phase: 1,
      answer: ANSWER.toString(),
      startedAt: CLOSE - 612,
      updatedAt: CLOSE - 600,
      ageAtBellSec: 600,
    },
    after: { kind: "next", roundId: (ROUND + 1n).toString(), updatedAt: CLOSE + 900 },
    latestRoundIdAtSettle: (ROUND + 1n).toString(),
    guards: {
      corpAction: false,
      oraclePaused: false,
      answerOk: true,
      ageSec: 600,
      staleMaxSec: settlement.CL_STALE_MAX,
      jumpRatio: "1.0087",
      refPrice8: REF.toString(),
    },
  },
  markets: [
    // ABOVE: outcome 1 (Yes) when the close is above the strike; $190.15 is 1.1% above $188.00.
    market("market-above", "ABOVE", [18_800_000_000n], 1),
    // RANGE: the winner is the number of edges below the close (190.15 → bucket 2, 189–192), clear of both bands.
    market("market-range", "RANGE", [18_600_000_000n, 18_900_000_000n, 19_200_000_000n], 2),
  ],
  verification: null,
};

const v = await proof.verifyBundle(bundle);
if (v.level !== 1 || !v.ok || !v.recomputeOk)
  throw new Error(`unexpected verification ${v.level}: ${JSON.stringify(v.checks)}`);
bundle.markets = bundle.markets.map((m, i) => ({ ...m, recomputed: v.markets[i] ?? null }));
bundle.verification = {
  level: v.level,
  ok: v.ok,
  checks: v.checks,
  notes: v.notes,
  recomputeOk: v.recomputeOk,
  verifier: v.verifier,
  rpc: v.rpc,
  verifiedAtBlock: 1204,
};

const wire: Settlement = {
  ...bundle,
  tokenIsView: false,
  stockToken: bundle.token,
  summary: {
    level: v.level,
    verifyOk: v.ok,
    recomputeOk: v.recomputeOk,
    builtBlock: 1204,
    rpc: v.rpc,
  },
};
const out = join(here, "settlement.json");
writeFileSync(out, `${JSON.stringify(wire, null, 2)}\n`);
Bun.spawnSync(["bun", "x", "biome", "format", "--write", out], { stdout: "ignore" });
console.log(`settlement.json: level ${v.level}, recompute ${v.recomputeOk}`);
