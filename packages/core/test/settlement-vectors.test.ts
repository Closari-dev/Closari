import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { settlement as S } from "../src/index.ts";

const FILE = join(
  import.meta.dir,
  "..",
  "..",
  "..",
  "contracts",
  "test",
  "vectors",
  "settlement.json",
);
type RoundV = { roundId: string; answer: string; updatedAt: number };
type Vectors = {
  closeRuleCount: number;
  closeRule: {
    name: string;
    closeTs: number;
    currentPhase: number;
    oldAggregatorReverts: boolean;
    roundCount: number;
    rounds: RoundV[];
    expected: string;
  }[];
  guardsCount: number;
  guards: {
    name: string;
    corpAction: boolean;
    oraclePaused: boolean;
    answer: string;
    updatedAt: number;
    closeTs: number;
    refPrice8: string;
    expected: number;
  }[];
  tieCount: number;
  tie: { name: string; s: string; edge: string; band: number; expected: boolean }[];
  narrowCount: number;
  narrow: { name: string; edges: string[]; band: number; expected: boolean }[];
  referenceCount: number;
  reference: {
    name: string;
    answer: string;
    updatedAt: number;
    now: number;
    tickPrice8: string;
    prevClose8: string;
    expected: string;
  }[];
};
const v = JSON.parse(readFileSync(FILE, "utf8")) as Vectors;

describe("shared settlement vectors (contracts/test/vectors/settlement.json)", () => {
  test("counts match the lists", () => {
    expect(v.closeRule.length).toBe(v.closeRuleCount);
    expect(v.guards.length).toBe(v.guardsCount);
    expect(v.tie.length).toBe(v.tieCount);
    expect(v.narrow.length).toBe(v.narrowCount);
    expect(v.reference.length).toBe(v.referenceCount);
    expect(v.closeRuleCount).toBeGreaterThan(8);
    for (const c of v.closeRule) expect(c.rounds.length).toBe(c.roundCount);
  });
  test("close rule", () => {
    for (const c of v.closeRule) {
      const rounds = c.rounds.map((r) => ({
        roundId: BigInt(r.roundId),
        answer: BigInt(r.answer),
        startedAt: r.updatedAt,
        updatedAt: r.updatedAt,
      }));
      const got = S.closeRule(rounds, c.closeTs, BigInt(c.currentPhase));
      expect([c.name, (got?.roundId ?? 0n).toString()]).toEqual([c.name, c.expected]);
    }
  });
  test("guards", () => {
    for (const g of v.guards) {
      const got = S.closeGuards({ ...g, answer: BigInt(g.answer), refPrice8: BigInt(g.refPrice8) });
      expect([g.name, got]).toEqual([g.name, g.expected]);
    }
  });
  test("tie band", () => {
    for (const t of v.tie)
      expect([t.name, S.tieZone(BigInt(t.s), BigInt(t.edge), t.band)]).toEqual([
        t.name,
        t.expected,
      ]);
  });
  test("skip reason 6", () => {
    for (const n of v.narrow)
      expect([n.name, S.rangeBucketNarrow(n.edges.map(BigInt), n.band)]).toEqual([
        n.name,
        n.expected,
      ]);
  });
  test("listing reference", () => {
    for (const b of v.reference) {
      const got = S.listingReference({
        answer: BigInt(b.answer),
        updatedAt: b.updatedAt,
        now: b.now,
        tickPrice8: BigInt(b.tickPrice8),
        prevClose8: BigInt(b.prevClose8) || null,
      });
      expect([b.name, got ?? "ok"]).toEqual([b.name, b.expected]);
    }
  });
});
