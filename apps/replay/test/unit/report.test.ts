import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { readDataset } from "../../src/dataset.ts";
import {
  buildReport,
  type Decided,
  haltAdvice,
  type Mismatches,
  renderReport,
  type Section,
} from "../../src/report.ts";

const d = readDataset(join(import.meta.dir, "../../../../replay/datasets/synthetic"));
const source = {
  dataset: { id: "synthetic", manifestSha256: "ab".repeat(32) },
  contracts: { commit: "c".repeat(40), tree: "d".repeat(40) },
};
const same: Mismatches = { count: 0, tokenDays: 35 };
const report = (logic: Mismatches = same, fork: Mismatches = same, data = d) =>
  buildReport(data, source, { launch: { logic, fork }, production: { logic, fork } });
const production = (r = report()) => r.sections[1] as Section;
const gateOf = (s: Section, id: string) => {
  const g = s.gates.find((x) => x.id === id);
  if (!g) throw new Error(`no gate ${id}`);
  return g;
};

// SYNA has 12 listed days, SYNB 12, SYNC 10: one is missed and one is refused. Void: SYNA Dec 4 (STALE); SYNB Nov 20
// (BAD_PRICE), Nov 23 (NO_PRICE), Nov 24 (ORACLE_PAUSED), Dec 1 (CORP_ACTION); SYNC Nov 18 and Dec 1 (CORP_ACTION), Dec 3
// (BAD_PRICE). That leaves 26 days with 6 ABOVE markets and a range each.
describe("the gates on the synthetic dataset, counted by hand", () => {
  test("token-days closed from a round, and day voids", () => {
    const closed = gateOf(production(), "closed-from-a-round");
    expect(closed).toMatchObject({
      basis: "30 of 34 listed token-days",
      limit: 0.99,
      status: "fail",
    });
    expect(closed.value).toBeCloseTo(30 / 34, 12);
    // The four without a usable round, and the pause. The three corporate actions do not count.
    expect(gateOf(production(), "day-voids")).toMatchObject({
      basis: "5 of 34 listed token-days",
      status: "fail",
    });
  });

  test("ties, all of them SYNA's: 8 strikes and 4 ranges", () => {
    expect(gateOf(production(), "above-ties")).toMatchObject({
      basis: "8 of 156 markets",
      limit: 0.08,
      status: "pass",
    });
    expect(gateOf(production(), "range-ties")).toMatchObject({
      basis: "4 of 26 markets",
      limit: 0.3,
      status: "pass",
    });
  });

  test("by stock", () => {
    const [a, b, c] = production().byStock;
    expect(a).toEqual({
      ticker: "SYNA",
      tokenDays: 12,
      refused: {},
      dayVoids: { STALE: ["2026-12-04"] },
      skippedMarkets: 0,
      above: { markets: 66, ties: 8 },
      range: { markets: 11, ties: 4 },
    });
    expect(b?.dayVoids).toEqual({
      BAD_PRICE: ["2026-11-20"],
      NO_PRICE: ["2026-11-23"],
      ORACLE_PAUSED: ["2026-11-24"],
      CORP_ACTION: ["2026-12-01"],
    });
    expect(c?.refused).toEqual({ BadReferencePrice: 1 });
    expect(c?.tokenDays).toBe(11);
  });

  test("decided at 15:50: all but two strikes and two ranges", () => {
    // Of the 52 near strikes 4 tie, of the 26 ranges 4. Ten minutes before the bell SYNA's Nov 17 stood at 101.20, in the
    // zone of 101.5, and SYNB's Dec 3 at 257.60, in the zone of 258.5: each leaves one strike and the range open.
    const { above, range } = production().halt;
    expect(above[0]).toEqual({ minutesBefore: 10, markets: 52, resolved: 48, decided: 46 });
    expect(range[0]).toEqual({ minutesBefore: 10, markets: 26, resolved: 22, decided: 20 });
    expect(above[1]?.minutesBefore).toBe(30);
  });

  test("the feeds: SYNB changes its aggregator six times and SYNC once", () => {
    const { phaseChanges, ageAtBell } = report().rounds;
    expect(phaseChanges).toBe(7);
    expect(ageAtBell).toMatchObject({ longest: 87_301, longestOn: "SYNA 2026-12-04" });
  });
});

describe("a gate passes only on data", () => {
  test("a comparison that did not run is not measured, and a difference fails", () => {
    const none = production(report({ missing: "not run" }));
    expect(gateOf(none, "logic-mismatches")).toMatchObject({
      value: null,
      status: "not measured",
      basis: "not run",
    });
    expect(gateOf(production(), "logic-mismatches").status).toBe("pass");
    const one = production(report(same, { count: 1, tokenDays: 35 }));
    expect(gateOf(one, "fork-mismatches").status).toBe("fail");
  });

  test("the pool's simulated loss has no data, so no profile passes as a whole", () => {
    expect(gateOf(production(), "pool-loss-above-budget").status).toBe("not measured");
    expect(report().passed).toEqual({ launch: false, production: false });
  });

  test("unknown token states leave the day voids unmeasured, and are listed", () => {
    const blind = structuredClone(d);
    const [day] = blind.tokens.SYNA ?? [];
    if (day) day.settlement = "unknown";
    const r = report(same, same, blind);
    expect(gateOf(production(r), "day-voids")).toMatchObject({
      value: null,
      status: "not measured",
    });
    expect(r.unknownTokenDays).toEqual(["SYNA 2026-11-17"]);
  });

  test("the launch profile has its own stocks, and nothing is measured without them", () => {
    const [launch] = report().sections;
    expect(launch?.stocks).toEqual(["NVDA", "TSLA", "PLTR"]);
    expect(gateOf(launch as Section, "above-ties")).toMatchObject({
      limit: 0.1,
      value: null,
      status: "not measured",
    });
  });
});

test("the halt moves only when more than 95% of both kinds are decided", () => {
  const at = (decided: number, resolved = 100): Decided => ({
    minutesBefore: 10,
    markets: resolved,
    resolved,
    decided,
  });
  expect(haltAdvice(at(96), at(96))).toBe("15:30");
  expect(haltAdvice(at(95), at(99))).toBe("15:50");
  expect(haltAdvice(at(99), at(95))).toBe("15:50");
  expect(haltAdvice(at(0, 0), at(0, 0))).toBe("15:50");
});

test("the text names every gate, its result and the sources, and has no hole in it", () => {
  const r = report({ count: 2, tokenDays: 35 }, { missing: "the fork replay has not run" });
  const text = renderReport(r);
  for (const g of production(r).gates) expect(text).toContain(`| ${g.name} |`);
  expect(text).toContain("| 2 | at most 0 | **fail** | 35 token-days, every value |");
  expect(text).toContain(
    "| not measured | at most 0 | **not measured** | the fork replay has not run |",
  );
  expect(text).toContain(
    "- **The production profile:** 2 of 7 gates pass, 3 fail, 2 not measured.",
  );
  expect(text).toContain("- **When trading stops:** stay at 15:50, as the contracts do.");
  expect(text).toMatch(/the rates differ by \d+\.\d to \d+\.\d percentage points/);
  expect(text).toContain(source.dataset.manifestSha256);
  expect(text).toContain(source.contracts.tree);
  expect(text.indexOf("## The launch profile")).toBeLessThan(
    text.indexOf("## The production profile"),
  );
  expect(text).not.toMatch(/NaN|undefined|null|Infinity/);
});
