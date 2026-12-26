import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { readDataset } from "../../src/dataset.ts";
import { buildReport, type Mismatches, renderReport, type Section } from "../../src/report.ts";
import { CLOSE_DISTANCE_ON_BASE, PROFILES } from "../../src/settings.ts";

setDefaultTimeout(60_000);

const d = readDataset(join(import.meta.dir, "../../../../replay/datasets/synthetic"));
const source = {
  dataset: { id: "synthetic", manifestSha256: "ab".repeat(32) },
  contracts: { commit: "c".repeat(40), tree: "d".repeat(40) },
};
const same: Mismatches = { count: 0, tokenDays: 35 };
const report = (logic: Mismatches = same, fork: Mismatches = same, data = d) =>
  buildReport(data, source, { launch: { logic, fork }, production: { logic, fork } });
/** One report for the tests that change nothing: each one simulates every market again. */
const BASE = report();
const production = (r = BASE) => r.sections[1] as Section;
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

  test("decided when trading ends at the open", () => {
    // 26 days without a void, two near strikes and a range each. Of the strikes 4 tie, of the ranges 4.
    const { above, range } = production().decided;
    expect(above).toMatchObject({ markets: 52, resolved: 48 });
    expect(range).toMatchObject({ markets: 26, resolved: 22 });
    // By hand for one day: SYNA on 2026-11-17 alone, strikes 98.5 and 101.5. The feed moves in a straight line from 100
    // to 101.20, 5,400 s before the bell, so at the open it is between the two and outside both tie zones: all three
    // winners of the close at 100.60 are given already.
    const one = structuredClone(d);
    one.manifest.tickers = one.manifest.tickers.slice(0, 1);
    one.tokens.SYNA = one.tokens.SYNA?.slice(0, 1) ?? [];
    const alone = production(report(same, same, one)).decided;
    expect(alone).toEqual({
      above: { markets: 2, resolved: 2, decided: 2 },
      range: { markets: 1, resolved: 1, decided: 1 },
    });
  });

  test("the feeds: SYNB changes its aggregator six times and SYNC once", () => {
    const { phaseChanges, ageAtBell } = BASE.rounds;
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

  test("the budget gate comes from the simulation, and a profile passes only as a whole", () => {
    expect(gateOf(production(), "pool-loss-above-budget")).toMatchObject({
      value: 0,
      status: "pass",
    });
    expect(gateOf(production(), "pool-loss-above-budget").basis).toStartWith(
      "238 simulated markets",
    );
    // All 34 listed days, 7 markets each: a day that ends void is traded as well.
    // Two gates of the synthetic data fail on purpose, and the launch profile has none of its stocks.
    expect(BASE.passed).toEqual({ launch: false, production: false });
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

  test("a template without a range has no gate for one, and no market of it was skipped", () => {
    // The launch profile on SYNA, SYNB and SYNC: 26 days without a void, one market each.
    const { stocks } = PROFILES.launch;
    PROFILES.launch.stocks = undefined;
    const r = (() => {
      try {
        return report();
      } finally {
        PROFILES.launch.stocks = stocks;
      }
    })();
    const launch = r.sections[0] as Section;
    expect(launch).toMatchObject({ strikeBps: [0], edgeBps: [], budget: "2000000" });
    expect(launch.gates.map((g) => g.id)).not.toContain("range-ties");
    expect(launch.gates).toHaveLength(6);
    expect(production(r).gates).toHaveLength(7);
    expect(launch.byStock.map((s) => [s.skippedMarkets, s.range.markets])).toEqual([
      [0, 0],
      [0, 0],
      [0, 0],
    ]);
    // The limit is the rule's, and the report says when it was set and what it stands on.
    expect(launch.ties?.isLimit).toBe(true);
    expect(gateOf(launch, "above-ties").limit).toBe(launch.ties?.limit as number);
    expect(gateOf(launch, "above-ties").basis).toContain(
      "of 26 markets; the limit was set on 2026-12-24, after this window's value was seen",
    );
    // 34 markets were listed; 8 days are void, and the ties come on top.
    const ties = launch.byStock.reduce((n, s) => n + s.above.ties, 0);
    expect(launch.voids).toEqual({ markets: 34, voided: 8 + ties });
    expect(gateOf(launch, "pool-loss-above-budget")).toMatchObject({ value: 0, status: "pass" });
    // The strike at the listing's price is the nearest one.
    expect(launch.decided.above.markets).toBe(26);
    expect(launch.decided.range).toEqual({ markets: 0, resolved: 0, decided: 0 });
    const text = renderReport(r);
    expect(text).toContain("Strike 0%, no range market, 2 USDG for each market.");
    expect(text).toContain("| ABOVE at the listing's price |");
    expect(text).toMatch(/About one market in (two|three|four) ends void with the launch profile/);
    expect(text).toMatch(
      /- \*\*The launch profile:\*\* .* The limit of one gate was set after its result was seen\./,
    );
    // Whoever deposits reads what the simulation found, from the simulation itself: SYNA, SYNB and SYNC at 2 USDG each.
    const { atStake, base, others } = launch.simulated as NonNullable<Section["simulated"]>;
    expect(production(r).simulated).toBeNull();
    expect([base.days, base.down > 0 && base.down < 12, atStake]).toEqual([12, true, 6]);
    expect(others.map((x) => x.days)).toEqual([12, 12, 12]);
    expect(text).toContain("Whoever deposits can lose money, up to all of it");
    const mean = `${base.average < 0 ? "" : "it gained "}${Math.abs(base.average).toFixed(2)}`;
    expect(text).toContain(
      `the pool lost money on ${base.down} of the 12 days, and on average ${mean} USDG a day. At most 6 USDG a day were at stake`,
    );
    expect(text).toContain("`bun run replay simulate synthetic launch`");
    // Once, in the launch section: production has its fixed limit.
    expect(text.split("was set after the result was known").length).toBe(2);
    expect(text).toContain("The limit until then was 10%, and the template would have failed it.");
    expect(text).toContain("it only catches a large problem");
    expect(text).not.toMatch(/NaN|undefined|null|Infinity/);
    expect(text).toContain("| ABOVE at 1.5% |");
  });

  test("on Base: its own name, coin and stocks, the launch only, and a rule older than the data", () => {
    // The synthetic feeds under the names of two launch stocks, as if they had been read on Base.
    const base = structuredClone(d);
    base.manifest.chain = 8453;
    const names: Record<string, string> = { SYNA: "NVDA", SYNB: "TSLA" };
    const tickers = base.manifest.tickers.filter((t) => names[t.ticker]);
    for (const t of tickers) {
      const name = names[t.ticker] as string;
      base.rounds[name] = base.rounds[t.ticker] ?? [];
      base.tokens[name] = base.tokens[t.ticker] ?? [];
      t.ticker = name;
    }
    base.manifest.tickers = tickers;
    base.rounds = { NVDA: base.rounds.NVDA ?? [], TSLA: base.rounds.TSLA ?? [] };
    base.tokens = { NVDA: base.tokens.NVDA ?? [], TSLA: base.tokens.TSLA ?? [] };
    const r = buildReport(base, source, { launch: { logic: same, fork: same } });
    expect(r.chain).toEqual({ id: 8453, name: "Base", coin: "USDC" });
    expect(r.sections.map((s) => [s.profile, s.stocks])).toEqual([["launch", ["NVDA", "TSLA"]]]);
    expect(r.passed.production).toBeUndefined();
    const text = renderReport(r);
    expect(text).toContain("# Settlement replay on Base: 12 trading days to 2026-12-04");
    expect(text).toContain("recorded on chain 8453");
    expect(text).toContain(
      "In our simulation of 12 past trading days on Base (2026-11-17 to 2026-12-04, NVDA and TSLA, 2 USDC a market) with one skilled trader",
    );
    expect(text).toContain("At most 4 USDC a day were at stake");
    expect(r.sections[0]?.settings).toEqual({
      NVDA: { tickPrice8: "50000000", volBps: 300 },
      TSLA: { tickPrice8: "50000000", volBps: 380 },
    });
    expect(text).toContain("opening prices: NVDA 0.50 and 3%, TSLA 0.50 and 3.8%.");
    expect(text).toContain("the rule for the limit is older than this data");
    expect(text).toContain("with the real feeds and mock tokens that give the recorded states");
    expect(text).not.toContain("The limit of one gate was set after its result was seen");
    expect(text).not.toContain("was set after the result was known");
    expect(text).not.toMatch(/USDG|NaN|undefined|null|Infinity|production/);
  });

  test("a longer window stands beside the gate and the pool's result, and changes neither", () => {
    const r = structuredClone(BASE);
    const launch = r.sections[0] as Section;
    const day = (days: number, down: number, average: number) => ({ days, down, average });
    launch.stocks = ["NVDA", "TSLA"];
    const row = (ticker: string, expected: number) => ({ ticker, markets: 30, ties: 3, expected });
    launch.ties = {
      expected: 0.118,
      standardError: 0.042,
      limit: 0.21,
      isLimit: true,
      byStock: [row("NVDA", 0.132), row("TSLA", 0.105)],
    };
    launch.simulated = { atStake: 6, base: day(30, 18, -1.09), others: [day(30, 17, -1)] };
    r.chain = { id: 8453, name: "Base", coin: "USDC" };
    expect(renderReport(r)).not.toContain("On all 95 trading days");
    r.longer = {
      dataset: { id: "long", manifestSha256: "ef".repeat(32) },
      window: { from: "2026-08-10", end: "2026-12-23", days: 95 },
      stocks: ["NVDA", "TSLA"],
      aboveTies: {
        id: "above-ties",
        name: "",
        rule: "at most",
        unit: "share",
        limit: 0.17,
        value: 33 / 188,
        basis: "33 of 188 markets; a note",
        status: "fail",
      },
      voids: { markets: 190, voided: 35 },
      simulated: { atStake: 6, base: day(95, 66, -1.167), others: [] },
    };
    const text = renderReport(r);
    expect(text).toContain(
      "the same gate has 17.6% (33 of 188 markets) against at most 17.0%, and **would fail**.",
    );
    expect(text).toContain("NVDA 13.7% and 13.2%, TSLA 14.4% and 10.5%");
    expect(text).toContain(
      "**On all 95 trading days** that NVDA and TSLA have on this chain (2026-08-10 to 2026-12-23), with the same markets and the same trader, the pool lost money on 66 of the 95 days, and on average 1.17 USDC a day.",
    );
    expect(text).toContain(
      "the pool lost money on 18 of the 30 days, and on average 1.09 USDC a day.",
    );
    expect(text).toContain("--beside long`");
    launch.voids = { markets: 60, voided: 11 };
    expect(renderReport(r)).toContain("11 of 60 in this window, and 35 of 190 on all 95 days.");
    expect(text).toContain("ef".repeat(32));
  });

  test("the distance from the exchange's closing price, for the six stocks it was measured on", () => {
    expect(BASE.closeDistance).toBeNull();
    expect(renderReport(BASE)).toContain("no file with share closes was supplied");
    const r = structuredClone(BASE);
    r.closeDistance = CLOSE_DISTANCE_ON_BASE;
    const text = renderReport(r);
    expect(text).toContain("**The largest distance was 1.37%:** INTC on 2026-10-30.");
    expect(text).toContain("within 0.42% of each other on 95% of the days");
    expect(text).toContain(
      "**On 0 of the 474 stock days with a winner did the closing price lie on the other side",
    );
    expect(text).toContain("a true rate of up to 0.6%");
    expect(text).toContain("a distance just over 0.5% is enough");
    expect(text).toContain("7 of the 570 stock days were over 0.5%, 1 over 1%.");
  });

  test("the sentence for whoever deposits, with the figures of the launch window", () => {
    const r = structuredClone(BASE);
    const day = (down: number, average: number) => ({ days: 30, down, average });
    (r.sections[0] as Section).simulated = {
      atStake: 9,
      base: day(20, -1.374),
      others: [day(21, -1.334), day(18, -1.245), day(21, -1.214)],
    };
    const text = renderReport(r);
    // The old chain keeps its coin. The site shows the figures of Base's dataset.
    expect(text).toContain(
      "In our simulation of 30 past trading days with one skilled trader, the pool lost money on 20 of the 30 days, and on average 1.37 USDG a day.",
    );
    expect(text).toContain(
      "the pool lost money on 18 to 21 of the 30 days, and it lost 1.21 to 1.33 USDG a day on average.",
    );
  });

  test("a stock far above its expected ties is named, one near it is not", () => {
    const r = structuredClone(BASE);
    const launch = r.sections[0] as Section;
    launch.ties = {
      expected: 0.111,
      standardError: 0.0333,
      limit: 0.18,
      isLimit: true,
      byStock: [
        { ticker: "NVDA", markets: 29, ties: 2, expected: 0.132 },
        { ticker: "TSLA", markets: 30, ties: 8, expected: 0.105 },
        { ticker: "PLTR", markets: 30, ties: 5, expected: 0.097 },
      ],
    };
    const text = renderReport(r);
    expect(text).toContain("**To be watched: TSLA.** 8 of its 30 markets");
    expect(text).toContain("Here 11.1% plus two times 3.3%, so 18.0%.");
    expect(text.split("To be watched").length).toBe(2);
  });

  test("the launch profile has its own stocks, and nothing is measured without them", () => {
    const [launch] = BASE.sections;
    expect(launch?.stocks).toEqual(["NVDA", "TSLA", "AMZN", "GOOGL", "INTC", "MSTR"]);
    expect(gateOf(launch as Section, "above-ties")).toMatchObject({
      limit: 0,
      value: null,
      status: "not measured",
    });
  });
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
    "- **The production profile:** 3 of 7 gates pass, 3 fail, 1 not measured.",
  );
  expect(text).toContain("There is no simulation of the launch profile on this data.");
  expect(text).not.toContain("The team funds the pool");
  expect(text).toContain("| Decided at 9:30, of those with a winner |");
  expect(text).toContain(source.dataset.manifestSha256);
  expect(text).toContain(source.contracts.tree);
  expect(text.indexOf("## The launch profile")).toBeLessThan(
    text.indexOf("## The production profile"),
  );
  expect(text).not.toMatch(/NaN|undefined|null|Infinity/);
});
