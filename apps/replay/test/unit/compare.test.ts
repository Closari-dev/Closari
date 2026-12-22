import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { settlement } from "@closari/core";
import { compare } from "../../src/compare.ts";
import { readDataset } from "../../src/dataset.ts";
import { hints, proxyAt } from "../../src/prepare.ts";
import { replay } from "../../src/reference.ts";
import type { DayResult } from "../../src/types.ts";

const d = readDataset(join(import.meta.dir, "../../../../replay/datasets/synthetic"));
const reference = replay(d);
type Listed = Extract<DayResult, { close: unknown }>;

/** The comparison with a copy of the reference output that `change` has altered. */
function against(change: (lines: DayResult[]) => void) {
  const lines = structuredClone(reference);
  change(lines);
  return compare(reference, { name: "solidity", lines }, 35);
}

describe("compare", () => {
  test("the same output on both sides passes, and says how much it compared", () => {
    const c = against(() => {});
    expect(c.errors).toEqual([]);
    expect(c.tokenDays).toBe(35);
    expect(c.unmeasured).toBe(0);
    // A listed day has 3 names, 2 + 3 values for the reference and the close, 6 x 2 for the strikes and 3 for the range.
    expect(c.values).toBe(34 * 23 + 4);
  });

  test("one altered value fails, and names the token, the day, the field and both values", () => {
    const at = (iso: string) => reference.findIndex((r) => r.ticker === "SYNA" && r.iso === iso);
    const price = against((l) => {
      (l[at("2026-11-17")] as Listed).close.price8 = "10060000001";
    });
    expect(price.errors).toEqual([
      'SYNA 2026-11-17 close.price8: reference "10060000000", solidity "10060000001"',
    ]);
    const outcome = against((l) => {
      const { above } = l[at("2026-11-19")] as Listed;
      (above[3] as (typeof above)[number]).outcome = 1;
    });
    expect(outcome.errors).toEqual([
      'SYNA 2026-11-19 above[3].outcome: reference "TIE_ZONE", solidity 1',
    ]);
  });

  test("a value that only one side has fails", () => {
    const c = against((l) => {
      delete (l[0] as Partial<Listed>).range;
    });
    expect(c.errors).toEqual([
      'SYNA 2026-11-17 range.edges8[0]: reference "9850000000", solidity nothing',
      'SYNA 2026-11-17 range.edges8[1]: reference "10150000000", solidity nothing',
      "SYNA 2026-11-17 range.outcome: reference 1, solidity nothing",
    ]);
  });

  test("fewer token-days than the dataset has, none at all, or one of them twice", () => {
    expect(against((l) => l.pop()).errors).toEqual([
      "SYNC 2026-12-04: solidity does not have it",
      "compared 34 token-days, the dataset has 35",
    ]);
    expect(compare([], { name: "solidity", lines: [] }, 0).errors).toEqual([
      "compared 0 token-days, the dataset has 0",
    ]);
    // Both sides leave out the same day: they agree, and it is still a failure.
    const short = reference.slice(1);
    expect(compare(short, { name: "solidity", lines: short }, 35).errors).toEqual([
      "compared 34 token-days, the dataset has 35",
    ]);
    expect(against((l) => l.push(l[0] as DayResult)).errors).toEqual([
      "SYNA 2026-11-17: solidity has it twice",
    ]);
  });

  test("a token-day whose token state is unknown is counted apart", () => {
    const blind = structuredClone(d);
    for (const t of blind.tokens.SYNB ?? []) t.settlement = "unknown";
    const lines = replay(blind);
    expect(compare(lines, { name: "solidity", lines }, 35)).toMatchObject({
      errors: [],
      tokenDays: 35,
      unmeasured: 12,
    });
    // The pause of Nov 24 and the scheduled change of Dec 1 cannot be seen then.
    const voids = lines.flatMap((r) => ("close" in r ? [r.close.dayVoid] : []));
    expect(voids.filter((v) => v === "ORACLE_PAUSED")).toEqual([]);
    expect(voids.filter((v) => v === "CORP_ACTION")).toHaveLength(2); // SYNC's two
  });
});

describe("prepare", () => {
  test("the keeper's own search finds the close round worked out by hand, on every listed day", async () => {
    const found = new Map((await hints(d)).map((h) => [`${h.ticker} ${h.iso}`, h.roundId]));
    expect(found.size).toBe(35);
    for (const c of d.manifest.cases ?? []) {
      if ("refused" in c.expected) continue;
      const day = `${c.ticker} ${c.iso}`;
      expect({ day, id: found.get(day) }).toEqual({ day, id: c.expected.close.roundId });
    }
  });

  test("a round that was not collected answers as written, one that does not exist answers zeros", async () => {
    const rounds = d.rounds.SYNA ?? [];
    const [opening, earliest] = rounds as [settlement.Round, settlement.Round];
    const last = rounds.at(-1) as settlement.Round;
    const updatedAt = async (ts: number, id: bigint) => {
      const read = proxyAt(rounds, ts).readContract as unknown as (c: object) => Promise<bigint[]>;
      return Number((await read({ functionName: "getRoundData", args: [id] }))[3]);
    };
    expect(settlement.aggRoundOf(earliest.roundId)).toBe(1_201n);
    expect(await updatedAt(last.updatedAt, opening.roundId + 1n)).toBe(opening.updatedAt);
    expect(await updatedAt(last.updatedAt, earliest.roundId - 1n)).toBe(opening.updatedAt);
    expect(await updatedAt(last.updatedAt, last.roundId)).toBe(last.updatedAt);
    expect(await updatedAt(last.updatedAt, last.roundId + 1n)).toBe(0);
    expect(await updatedAt(last.updatedAt - 1, last.roundId)).toBe(0); // not written yet
  });
});
