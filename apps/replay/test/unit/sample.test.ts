// Two real days of NVDA from chain 4663 (replay/datasets/sample, cut out of a collected dataset): 227 rounds, a tie,
// and a dividend step on the second day. No network.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settlement } from "@closari/core";
import { type Asset, type Chain, collect, openCache } from "../../src/collect.ts";
import { readDataset, renderDataset, verifyDataset } from "../../src/dataset.ts";
import { hints } from "../../src/prepare.ts";
import { replay } from "../../src/reference.ts";
import type { BlockRef } from "../../src/types.ts";
import { windowEnding } from "../../src/window.ts";

const DIR = join(import.meta.dir, "../../../../replay/datasets/sample");
const d = readDataset(DIR);
const { roundIdOf } = settlement;
const round = (n: number) => String(roundIdOf(1n, BigInt(n)));

test("the sample verifies", () => {
  expect(verifyDataset(DIR)).toEqual({ errors: [], tokenDays: 2 });
});

test("the keeper's search finds the last rounds before the bells", async () => {
  // Round 2751 is 110 s before the bell of Dec 1 and 2752 is 1,210 s after it; 2788 is 84 s before the one of Dec 2.
  expect((await hints(d)).map((h) => h.roundId)).toEqual([round(2751), round(2788)]);
});

test("the two days give the results worked out by hand", () => {
  // Reference 152.39053542: 144.77 > 145, 147.82 > 148, 150.10 > 150, 154.68 > 154.5, 156.96 > 157, 160.01 > 160.
  // The close of 156.58628526 lies 0.41 under 157, and half a percent of it is 0.78: a tie. The range edges are 150 and
  // 154.5, and 154.5 is 2.09 away.
  const [tie, dividend] = replay(d);
  expect(tie).toEqual({
    ticker: "NVDA",
    iso: "2026-12-01",
    token: "read",
    reference: { price8: "15239053542", roundId: "18446744073709554313" },
    close: { roundId: round(2751), price8: "15658628526", dayVoid: "NONE" },
    above: [
      { strike8: "14500000000", outcome: 1 },
      { strike8: "14800000000", outcome: 1 },
      { strike8: "15000000000", outcome: 1 },
      { strike8: "15450000000", outcome: 1 },
      { strike8: "15700000000", outcome: "TIE_ZONE" },
      { strike8: "16000000000", outcome: 0 },
    ],
    range: { edges8: ["15000000000", "15450000000"], outcome: 2 },
  });
  // Listed at 16:07 with a multiplier of 1.00077516; the dividend step to 1.00188193 came at 20:15 the same evening.
  expect(dividend).toMatchObject({
    reference: { price8: "15658628526", roundId: round(2751) },
    close: { roundId: round(2788), price8: "15169945165", dayVoid: "CORP_ACTION" },
  });
});

describe("the collector, fed with the sample's own rounds, blocks and token states", () => {
  const known = d.blocks.flatMap((b) => [b.listing, b.settlement]);
  const [from, to] = [known[0], known.at(-1)] as [BlockRef, BlockRef];
  const head: BlockRef = { ts: to.ts + 20_000, block: to.block + 190_000 };
  const points = [{ ts: from.ts - 1_000_000, block: 1 }, ...known, head];
  /** An even pace between the known blocks, each of them the last one of its second. */
  const tsOf = (n: number): number => {
    const i = Math.max(
      1,
      points.findIndex((p) => p.block >= n),
    );
    const [a, b] = [points[i - 1], points[i]] as [BlockRef, BlockRef];
    return a.ts + Math.ceil(((n - a.block) * (b.ts - a.ts)) / (b.block - a.block));
  };
  const [walk] = d.manifest.walked?.NVDA ?? [];
  const [earliest, last] = walk?.rounds ?? [0, 0];
  const rounds = d.rounds.NVDA ?? [];
  /** Rounds outside the sample are known by their time only. */
  const read = (id: bigint): settlement.Round | null => {
    const own = rounds.find((r) => r.roundId === id);
    if (own) return own;
    const n = Number(settlement.aggRoundOf(id));
    const updatedAt = n < earliest ? walk?.before : n === last + 1 ? walk?.after : null;
    return updatedAt ? { roundId: id, answer: 1n, startedAt: updatedAt, updatedAt } : null;
  };
  const states: Chain["states"] = async (block) => {
    const day = d.blocks.find((b) => b.listing.block === block || b.settlement.block === block);
    const when = day?.listing.block === block ? "listing" : "settlement";
    const line = d.tokens.NVDA?.find((t) => t.iso === day?.iso);
    const token = line?.[when];
    if (!line?.latestRounds || !token || token === "unknown") throw new Error("an unknown block");
    return [{ token, latest: BigInt(line.latestRounds[when]) }];
  };

  test("writes the same bytes again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "closari-sample-"));
    try {
      const again = await collect({
        chain: {
          header: async (n) => {
            const block = n === "latest" ? head.block : n;
            return { ts: tsOf(block), block };
          },
          latestRounds: async () => [roundIdOf(1n, BigInt(last + 1))],
          rounds: async (_, ids) => ids.map(read),
          states,
        },
        window: windowEnding("2026-12-02", 2),
        assets: [d.manifest.tickers[0] as Asset],
        cache: openCache(join(dir, "collected.jsonl")),
        log: () => {},
      });
      expect(Object.fromEntries(renderDataset(again))).toEqual(
        Object.fromEntries(renderDataset(d)),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
