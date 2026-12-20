// Writes settlement.json: a level-1 MockPyth proof bundle for NVDA on 2026-11-25 (one ABOVE and one RANGE
// market, a tier-A close, a stale Chainlink cross-check), with `verification` from core's verifyBundle, in M5a's
// wire form (settlements.get: diffBps as a decimal string, plus the indexer's `summary`).
// Run: bun apps/site/test/fixtures/make-settlement.ts
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { proof, settlement } from "@closari/core";
import { type Address, getAddress, type Hex, keccak256, toHex } from "viem";
import { mockUpdate } from "../../../../packages/core/test/proof-fixture.ts";
import type { Settlement } from "../../src/live/api/types.ts";

const here = dirname(fileURLToPath(import.meta.url));
const id = (label: string): Hex => keccak256(toHex(`closari-fixture:${label}`));
const addr = (label: string): Address => getAddress(`0x${id(label).slice(26)}`);

const FEED = keccak256(toHex("local:NVDA"));
const OPEN = 1_795_617_000; // 2026-11-25 09:30 ET
const CLOSE = 1_795_640_400; // 2026-11-25 16:00 ET
const WAD = 1_000_775_000_000_000_000n; // NVDA's multiplier snapshot
const RAW_PRICE = 19_000_000_000n; // Pyth share price, expo -8
const RAW_CONF = 9_000_000n;

const price8 = settlement.toTokenTerms(RAW_PRICE, WAD);
const conf8 = settlement.toTokenTermsConf(RAW_CONF, WAD);
const decisiveTx = id("close-tier-a");

const earlier: proof.Submission = {
  tx: id("close-tier-c"),
  block: 1188,
  sender: addr("keeper-1"),
  tier: "C",
  price8: settlement.toTokenTerms(18_995_000_000n, WAD).toString(),
  conf8: settlement.toTokenTermsConf(9_500_000n, WAD).toString(),
  publishTime: CLOSE - 42,
  updateFeeWei: "1",
  updateData: null,
  decoded: null,
  source: "unavailable",
  reason: "trace not archived",
};
const update = mockUpdate({
  feedId: FEED,
  price: RAW_PRICE,
  conf: RAW_CONF,
  expo: -8,
  publishTime: CLOSE,
  prevPublishTime: CLOSE - 1,
});
const decisive: proof.Submission = {
  tx: decisiveTx,
  block: 1190,
  sender: addr("keeper-2"),
  tier: "A",
  price8: price8.toString(),
  conf8: conf8.toString(),
  publishTime: CLOSE,
  updateFeeWei: "1",
  updateData: [update],
  decoded: proof.decodeMockUpdate(update),
  source: "calldata",
};

const market = (
  label: string,
  kind: "ABOVE" | "RANGE",
  edges: bigint[],
  winner: number,
): proof.BundleMarket => ({
  address: addr(label),
  kind,
  edges8: edges.map(String),
  state: "RESOLVED",
  winner,
  voidReason: null,
  voidPricesWad: [],
  settlePrice8: price8.toString(),
  recomputed: null,
});

const bundle: proof.Bundle = {
  token: addr("token-nvda"),
  ticker: "NVDA",
  dayId: 20782,
  date: "2026-11-25",
  pythId: FEED,
  clFeed: addr("chainlink-nvda"),
  multiplierSnapshot: WAD.toString(),
  refPrice8: "18850000000",
  openTs: OPEN,
  closeTs: CLOSE,
  close: {
    final: true,
    tier: "A",
    price8: price8.toString(),
    conf8: conf8.toString(),
    publishTime: CLOSE,
    firstSubmitTs: CLOSE + 4,
    dayVoid: "NONE",
    finalKind: "tierA",
    finalTx: decisiveTx,
    submissions: [earlier, decisive],
  },
  crossCheck: {
    available: true,
    roundId: "18446744073709552113",
    answer8: "19012000000",
    updatedAt: CLOSE - 1_500,
    fresh: false,
    diffBps: 1,
  },
  open: null,
  markets: [
    // ABOVE: outcome 1 (Yes) when the close is above the strike.
    market("market-above", "ABOVE", [18_800_000_000n], 1),
    // RANGE: the winner is the number of edges below the close (190.15 → bucket 2, 189–192).
    market("market-range", "RANGE", [18_600_000_000n, 18_900_000_000n, 19_200_000_000n], 2),
  ],
  verification: null,
};

const v = await proof.verifyBundle(bundle, { block: 1204 });
if (v.level !== 1 || !v.ok || !v.recomputeOk) throw new Error(`unexpected verification ${v.level}`);
bundle.markets = bundle.markets.map((m, i) => ({ ...m, recomputed: v.markets[i] ?? null }));
bundle.verification = {
  level: v.level,
  ok: v.ok,
  checks: v.checks,
  notes: v.notes,
  recomputeOk: v.recomputeOk,
  verifier: v.verifier,
  verifiedAtBlock: v.verifiedAtBlock,
};

const wire: Settlement = {
  ...bundle,
  crossCheck: {
    ...bundle.crossCheck,
    diffBps: bundle.crossCheck.diffBps === null ? null : String(bundle.crossCheck.diffBps),
  },
  summary: {
    level: v.level,
    verifyOk: v.ok,
    recomputeOk: v.recomputeOk,
    bytesUnavailable: false,
    builtBlock: 1204,
  },
};
const out = join(here, "settlement.json");
writeFileSync(out, `${JSON.stringify(wire, null, 2)}\n`);
Bun.spawnSync(["bun", "x", "biome", "format", "--write", out], { stdout: "ignore" });
console.log(`settlement.json: level ${v.level}, recompute ${v.recomputeOk}`);
