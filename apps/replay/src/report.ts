// The replay report (M8 spec §6.6): every gate with its value, limit and result, for the launch profile and for the
// production one. A number that has no data behind it is "not measured", and a gate without a number is not passed.
import { calendar, settlement } from "@closari/core";
import { BASE, chainOf, ROBINHOOD } from "./chains.ts";
import { RULES, replay } from "./reference.ts";
import {
  CLOSE_DISTANCE_ON_BASE,
  expectedTies,
  FIVE_YEAR_TIES,
  PROFILES,
  type Profile,
  type TieRule,
  tieRule,
  volBpsOf,
} from "./settings.ts";
import {
  budgetGate,
  byDay,
  type MarketResult,
  simulate,
  type Trading,
  tradingOf,
} from "./simulate.ts";
import type { Dataset, DayResult, Expected, Outcome } from "./types.ts";

type Listed = DayResult & Exclude<Expected, { refused: string }>;
const isListed = (r: DayResult): r is Listed => !("refused" in r);

/** One comparison of the contracts with the reference, or why there is none that counts. */
export type Mismatches = { count: number; tokenDays: number; of?: string } | { missing: string };
/** Which code and data a report is about. */
export type Source = {
  dataset: { id: string; manifestSha256: string };
  /** `tree`: `git rev-parse <commit>:contracts/src`. It names the sources whatever is committed around them. */
  contracts: { commit: string; tree: string };
};

export type Gate = {
  id: string;
  name: string;
  rule: "at least" | "at most";
  /** Shares are fractions of 1. */
  unit: "share" | "count";
  limit: number;
  value: number | null;
  /** What the value was counted on, or why there is none. */
  basis: string;
  status: "pass" | "fail" | "not measured";
};
/** `resolved`: the markets that have a winner. `decided`: those whose winner the feed already gave when trading ended. */
export type Decided = { markets: number; resolved: number; decided: number };
export type StockRow = {
  ticker: string;
  tokenDays: number;
  refused: Record<string, number>;
  dayVoids: Record<string, string[]>;
  skippedMarkets: number;
  above: { markets: number; ties: number };
  range: { markets: number; ties: number };
};
/** Simulated days, how many of them cost the pool money, and its result of an average day in USDG after its fees. */
export type PoolDays = { days: number; down: number; average: number };
export type TieRow = { ticker: string; markets: number; ties: number; expected: number };
export type Section = {
  profile: Reported;
  /** The stocks that the gates are counted on. */
  stocks: string[];
  strikeBps: readonly number[];
  edgeBps: readonly number[];
  budget: string;
  /** What each of the gates' stocks was listed with: the step of its strikes (8 decimals) and its volatility in basis points. */
  settings: Record<string, { tickPrice8: string; volBps: number }>;
  gates: Gate[];
  /** The markets that opened on the gates' stocks, and those of them that ended void for any reason. */
  voids: { markets: number; voided: number };
  /** The pool's result in the simulation, with the profile's own assumptions and with others. For the launch profile only:
   *  no pool runs with the other one. */
  simulated: { atStake: number; base: PoolDays; others: PoolDays[] } | null;
  /** What the volatility model expects of the ABOVE markets, and whether the gate's limit is that rule alone. */
  ties: (TieRule & { isLimit: boolean; byStock: TieRow[] }) | null;
  /** For information: what the feed already gave when trading ended. */
  decided: { above: Decided; range: Decided };
  byStock: StockRow[];
};
/** The same template on more days than the launch check asks for, so that nobody has to wonder about the choice of days. */
export type Longer = {
  dataset: Source["dataset"];
  window: { from: string; end: string; days: number };
  stocks: string[];
  aboveTies: Gate;
  voids: Section["voids"];
  simulated: Section["simulated"];
};
export type Report = {
  format: 2;
  /** The chain whose feeds and tokens were replayed, and the coin of the markets there. */
  chain: { id: number; name: string; coin: string };
  window: { from: string; end: string; days: number };
  source: Source;
  /** Whether every gate of the profile passed. */
  passed: Partial<Record<Reported, boolean>>;
  sections: Section[];
  /** For information: no gate counts it. */
  longer: Longer | null;
  rounds: {
    /** Seconds from the close round to the bell, on every listed day with a close round. */
    ageAtBell: { median: number; p95: number; longest: number; longestOn: string };
    /** Moves from one round to the next, in basis points. */
    steps: { count: number; median: number; p95: number; largest: number };
    phaseChanges: number;
  };
  /** Token-days whose token state could not be read. */
  unknownTokenDays: string[];
  /** For information, from the record in docs/measurements: only for the stocks that it was measured on. */
  closeDistance: typeof CLOSE_DISTANCE_ON_BASE | null;
  notMeasured: string[];
};

/** The profiles that a report has a section for, in this order. */
export const REPORTED = ["launch", "production"] as const satisfies Profile[];
export type Reported = (typeof REPORTED)[number];

/** The distance of the strikes nearest to the listing's price, in basis points. */
const nearest = (strikeBps: readonly number[]) => Math.min(...strikeBps.map(Math.abs));

const skipped = (o: Outcome) => typeof o === "string" && o.startsWith("SKIP_");
const ties = (os: Outcome[]) => os.filter((o) => o === "TIE_ZONE").length;
const quantile = (sorted: number[], q: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0;
const ascending = (a: number, b: number) => a - b;

function gate(g: Omit<Gate, "status">): Gate {
  if (g.value === null) return { ...g, status: "not measured" };
  const ok = g.rule === "at least" ? g.value >= g.limit : g.value <= g.limit;
  return { ...g, status: ok ? "pass" : "fail" };
}

function stockRow(ticker: string, rows: DayResult[]): StockRow {
  const refused: StockRow["refused"] = {};
  const dayVoids: StockRow["dayVoids"] = {};
  const row = { above: { markets: 0, ties: 0 }, range: { markets: 0, ties: 0 } };
  let skippedMarkets = 0;
  for (const r of rows) {
    if (!isListed(r)) {
      refused[r.refused] = (refused[r.refused] ?? 0) + 1;
      continue;
    }
    const [above, range] = [r.above.map((m) => m.outcome), r.range ? [r.range.outcome] : []];
    skippedMarkets += [...above, ...range].filter(skipped).length;
    const { dayVoid } = r.close;
    if (dayVoid !== "NONE") {
      dayVoids[dayVoid] = [...(dayVoids[dayVoid] ?? []), r.iso];
      continue; // the day void comes before the tie zone
    }
    for (const [kind, os] of [["above", above] as const, ["range", range] as const]) {
      row[kind].markets += os.filter((o) => !skipped(o)).length;
      row[kind].ties += ties(os);
    }
  }
  return { ticker, tokenDays: rows.length, refused, dayVoids, skippedMarkets, ...row };
}

/** For the strikes nearest to the reference and for the range: how many winners the last round before the halt gave. */
function decidedAtHalt(
  d: Dataset,
  profile: Profile,
  rows: Listed[],
): { above: Decided; range: Decided } {
  const { strikeBps } = PROFILES[profile];
  const near = strikeBps.flatMap((b, i) => (Math.abs(b) === nearest(strikeBps) ? [i] : []));
  const none = { markets: 0, resolved: 0, decided: 0 };
  const [above, range] = [{ ...none }, { ...none }];
  for (const r of rows) {
    if (r.close.dayVoid !== "NONE") continue;
    const at = calendar.haltTs(sessionOf(d, r.iso));
    const seen = (d.rounds[r.ticker] ?? []).filter((x) => x.updatedAt <= at);
    const last = seen.at(-1);
    const band = d.manifest.tickers.find((t) => t.ticker === r.ticker)?.tieBandBps;
    if (!last || band === undefined) continue;
    const count = (
      into: Decided,
      kind: settlement.KindName,
      edges8: string[],
      outcome: Outcome,
    ) => {
      if (skipped(outcome)) return;
      into.markets += 1;
      if (typeof outcome !== "number") return;
      into.resolved += 1;
      const close = { price8: last.answer, dayVoid: settlement.VoidReason.NONE };
      const then = settlement.marketOutcome(kind, edges8.map(BigInt), close, band);
      if (then.winner === outcome) into.decided += 1;
    };
    for (const i of near) {
      const m = r.above[i];
      if (m) count(above, "ABOVE", [m.strike8], m.outcome);
    }
    if (r.range) count(range, "RANGE", r.range.edges8, r.range.outcome);
  }
  return { above, range };
}

const sessionOf = (d: Dataset, iso: string) =>
  d.sessions.find((s) => s.iso === iso) as calendar.Session;
const bellOf = (d: Dataset, iso: string): number => sessionOf(d, iso).closeTs;

/** What the simulation is repeated with, to show how much its result depends on what it assumes. */
const OTHER_ASSUMPTIONS: Partial<Trading>[] = [
  { gas: 0 },
  { gas: 0.5 },
  { noise: { multiple: 5, size: 1, seed: 1 } },
];
function poolDays(rows: readonly MarketResult[]): PoolDays {
  const results = byDay(rows).map((x) => x.result);
  const sum = results.reduce((a, x) => a + x, 0);
  return {
    days: results.length,
    down: results.filter((x) => x < 0).length,
    average: results.length === 0 ? 0 : sum / results.length,
  };
}
/** The budgets of the day with the most of them: the most that the pool can lose on one day. */
function dearestDay(rows: readonly MarketResult[]): number {
  const days = new Map<string, number>();
  for (const r of rows) days.set(r.iso, (days.get(r.iso) ?? 0) + r.budget);
  return Math.max(0, ...days.values());
}

/** Beside the gate whose limit is `tieRule` alone. The rule was decided on Robinhood Chain's window, and nothing had been
 *  read from another chain by then. */
const limitNote = (chain: number) =>
  chain === ROBINHOOD.id
    ? "the limit was set on 2026-12-24, after this window's value was seen, see under the table"
    : "the rule for the limit is older than this data, see under the table";

function section(
  d: Dataset,
  profile: Reported,
  mismatches: { logic: Mismatches; fork: Mismatches },
): Section {
  const { strikeBps, edgeBps, stocks: chosen, aboveTieLimit } = PROFILES[profile];
  const hasRange = edgeBps.length > 0;
  const all = replay(d, RULES, PROFILES[profile]);
  const has = d.manifest.tickers.map((t) => t.ticker);
  // A dataset of another chain may hold some of the launch stocks only: their feeds there are not equally old.
  const found = chosen?.filter((t) => has.includes(t));
  const stocks = d.manifest.chain !== undefined && found?.length ? found : (chosen ?? has);
  const rows = all.filter((r) => stocks.includes(r.ticker));
  const listed = rows.filter(isListed);
  const byStock = d.manifest.tickers.map(({ ticker }) =>
    stockRow(
      ticker,
      all.filter((r) => r.ticker === ticker),
    ),
  );
  const mine = byStock.filter((s) => stocks.includes(s.ticker));
  const sum = (of: (s: StockRow) => number) => mine.reduce((n, s) => n + of(s), 0);

  const voids = listed.map((r) => r.close.dayVoid);
  const countOf = (...reasons: string[]) => voids.filter((v) => reasons.includes(v)).length;
  const noRound = countOf("NO_PRICE", "STALE", "BAD_PRICE");
  const paused = countOf("ORACLE_PAUSED");
  const blind = rows.filter((r) => r.token === "unknown").length;
  const share = (n: number, of: number) => (of === 0 ? null : n / of);
  const [aboveOf, rangeOf] = [sum((s) => s.above.markets), sum((s) => s.range.markets)];
  const [aboveTies, rangeTies] = [sum((s) => s.above.ties), sum((s) => s.range.ties)];
  const tieRows = mine.map(({ ticker, above }): TieRow => {
    const band = d.manifest.tickers.find((t) => t.ticker === ticker)?.tieBandBps ?? 0;
    return { ticker, ...above, expected: expectedTies(strikeBps, volBpsOf(ticker), band) };
  });
  const rule = tieRule(tieRows);
  const isLimit = aboveTieLimit === null;
  const opened = listed
    .flatMap((r) => [...r.above, ...(r.range ? [r.range] : [])])
    .filter((m) => !skipped(m.outcome));
  const compared = (m: Mismatches) =>
    "missing" in m
      ? { value: null, basis: m.missing }
      : {
          value: m.count,
          basis: `${m.tokenDays} token-days${m.of ? ` of ${m.of}` : ""}, every value`,
        };

  // One skilled trader on these days (simulate.ts). The gate asks for the budgets only.
  const trading = tradingOf(PROFILES[profile]);
  const simulated = simulate(d, PROFILES[profile], trading);
  const budget = budgetGate(simulated);

  const gates = [
    gate({
      id: "closed-from-a-round",
      name: "Token-days closed from a round",
      rule: "at least",
      unit: "share",
      limit: 0.99,
      value: share(listed.length - noRound, listed.length),
      basis: `${listed.length - noRound} of ${listed.length} listed token-days`,
    }),
    gate({
      id: "day-voids",
      name: "Day voids that are neither a corporate action nor a tie",
      rule: "at most",
      unit: "share",
      limit: 0.03,
      value: blind > 0 ? null : share(noRound + paused, listed.length),
      basis:
        blind > 0
          ? `the token state is unknown on ${blind} token-days`
          : `${noRound + paused} of ${listed.length} listed token-days`,
    }),
    gate({
      id: "above-ties",
      name: "ABOVE markets void in the tie zone",
      rule: "at most",
      unit: "share",
      limit: Math.min(aboveTieLimit ?? 1, rule?.limit ?? 0),
      value: share(aboveTies, aboveOf),
      basis: `${aboveTies} of ${aboveOf} markets${isLimit ? `; ${limitNote(chainOf(d.manifest.chain).id)}` : ""}`,
    }),
    // A template without range edges has no RANGE market, and no gate for one.
    ...(hasRange
      ? [
          gate({
            id: "range-ties",
            name: "RANGE markets void in the tie zone",
            rule: "at most",
            unit: "share",
            limit: 0.3,
            value: share(rangeTies, rangeOf),
            basis: `${rangeTies} of ${rangeOf} markets`,
          }),
        ]
      : []),
    gate({
      id: "logic-mismatches",
      name: "Differences between the contracts and the reference",
      rule: "at most",
      unit: "count",
      limit: 0,
      ...compared(mismatches.logic),
    }),
    gate({
      id: "fork-mismatches",
      // forge does not have the stock tokens of a chain with a registry: mocks say there what the real ones said.
      name: `The same on a fork of the chain, with the real feeds and ${chainOf(d.manifest.chain).registry === null ? "tokens" : "mock tokens that give the recorded states"}`,
      rule: "at most",
      unit: "count",
      limit: 0,
      ...compared(mismatches.fork),
    }),
    gate({
      id: "pool-loss-above-budget",
      name: "Budget gate: simulated markets that could cost the pool more than their budget",
      rule: "at most",
      unit: "count",
      limit: 0,
      value: budget.above,
      basis: `${budget.markets} simulated markets, at every moment and for every result`,
    }),
  ];
  return {
    profile,
    stocks,
    strikeBps,
    edgeBps,
    budget: String(PROFILES[profile].budget),
    settings: Object.fromEntries(
      d.manifest.tickers
        .filter((t) => stocks.includes(t.ticker))
        .map((t) => [t.ticker, { tickPrice8: t.tickPrice8, volBps: volBpsOf(t.ticker) }]),
    ),
    gates,
    voids: {
      markets: opened.length,
      voided: opened.filter((m) => typeof m.outcome !== "number").length,
    },
    simulated:
      profile !== "launch"
        ? null
        : {
            atStake: dearestDay(simulated),
            base: poolDays(simulated),
            others: OTHER_ASSUMPTIONS.map((change) =>
              poolDays(simulate(d, PROFILES[profile], { ...trading, ...change })),
            ),
          },
    ties: rule && { ...rule, isLimit, byStock: tieRows },
    decided: decidedAtHalt(d, profile, listed),
    byStock,
  };
}

function roundFacts(d: Dataset): Report["rounds"] {
  const ages: { age: number; on: string }[] = [];
  for (const r of replay(d).filter(isListed)) {
    const round = d.rounds[r.ticker]?.find((x) => String(x.roundId) === r.close.roundId);
    if (round) ages.push({ age: bellOf(d, r.iso) - round.updatedAt, on: `${r.ticker} ${r.iso}` });
  }
  ages.sort((a, b) => a.age - b.age);
  const longest = ages.at(-1);
  const { roundsFrom } = d.manifest.window;
  const steps: number[] = [];
  let phaseChanges = 0;
  for (const rounds of Object.values(d.rounds)) {
    const own = rounds.filter((r) => r.updatedAt >= roundsFrom);
    const opened = own.filter((r) => settlement.aggRoundOf(r.roundId) === 1n);
    phaseChanges += opened.filter((r) => settlement.phaseOf(r.roundId) > 1n).length;
    own.forEach((r, i) => {
      const before = own[i - 1];
      if (!before || settlement.phaseOf(before.roundId) !== settlement.phaseOf(r.roundId)) return;
      steps.push(
        Number((settlement.absDiff(r.answer, before.answer) * 1_000_000n) / before.answer) / 100,
      );
    });
  }
  steps.sort(ascending);
  const sorted = ages.map((a) => a.age);
  return {
    ageAtBell: {
      median: quantile(sorted, 0.5),
      p95: quantile(sorted, 0.95),
      longest: longest?.age ?? 0,
      longestOn: longest?.on ?? "",
    },
    steps: {
      count: steps.length,
      median: quantile(steps, 0.5),
      p95: quantile(steps, 0.95),
      largest: steps.at(-1) ?? 0,
    },
    phaseChanges,
  };
}

function windowOf(d: Dataset): Report["window"] {
  const listed = d.sessions.filter((s) => s.listed);
  return { from: listed[0]?.iso ?? "", end: d.manifest.window.end, days: listed.length };
}

function longerOf(d: Dataset, dataset: Source["dataset"]): Longer {
  const none: Mismatches = { missing: "not part of this" };
  const { stocks, gates, voids, simulated } = section(d, "launch", { logic: none, fork: none });
  const aboveTies = gates.find((g) => g.id === "above-ties") as Gate;
  return { dataset, window: windowOf(d), stocks, aboveTies, voids, simulated };
}

export function buildReport(
  d: Dataset,
  source: Source,
  mismatches: Partial<Record<Reported, { logic: Mismatches; fork: Mismatches }>>,
  beside?: { data: Dataset; dataset: Source["dataset"] },
): Report {
  const { id, name, coin } = chainOf(d.manifest.chain);
  const sections = REPORTED.flatMap((p) => {
    const m = mismatches[p];
    return m ? [section(d, p, m)] : [];
  });
  const names = d.manifest.tickers
    .map((t) => t.ticker)
    .sort()
    .join();
  const distance =
    id === BASE.id && names === [...CLOSE_DISTANCE_ON_BASE.stocks].sort().join()
      ? CLOSE_DISTANCE_ON_BASE
      : null;
  const passed = Object.fromEntries(
    sections.map((s) => [s.profile, s.gates.every((g) => g.status === "pass")]),
  ) as Report["passed"];
  return {
    format: 2,
    chain: { id, name, coin },
    window: windowOf(d),
    source,
    passed,
    sections,
    longer: beside ? longerOf(beside.data, beside.dataset) : null,
    rounds: roundFacts(d),
    unknownTokenDays: Object.entries(d.tokens).flatMap(([ticker, days]) =>
      days
        .filter((t) => t.listing === "unknown" || t.settlement === "unknown")
        .map((t) => `${ticker} ${t.iso}`),
    ),
    closeDistance: distance,
    notMeasured: [
      "The bounties and the gas of a day.",
      "The prices that a void market pays: nobody trades in the logic replay.",
      "Whether the pool has room for every market of a day: the replay's pool is made large enough.",
      ...(distance
        ? []
        : ["The token's price against the share's: no file with share closes was supplied."]),
    ],
  };
}

// ------------------------------------------------------------------ the text

const percent = (x: number) => `${(x * 100).toFixed(1)}%`;
const percent2 = (x: number) => `${(x * 100).toFixed(2)}%`;
const show = (g: Gate, x: number | null) =>
  x === null ? "not measured" : g.unit === "share" ? percent(x) : String(x);
const table = (head: string[], rows: string[][]) =>
  [head, head.map(() => "---"), ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n");
const usdg = (units: string) => `${Number(units) / 1e6} USDG`;
const bps = (list: readonly number[]) =>
  list.map((b) => `${b > 0 ? "+" : b < 0 ? "-" : ""}${Math.abs(b) / 100}%`).join(", ");
const template = ({ strikeBps, edgeBps }: Section) =>
  `${strikeBps.length === 1 ? "Strike" : "Strikes"} ${bps(strikeBps)}, ${edgeBps.length > 0 ? `range edges ${bps(edgeBps)}` : "no range market"}`;
const nearName = (strikeBps: readonly number[]) =>
  nearest(strikeBps) === 0
    ? "ABOVE at the listing's price"
    : `ABOVE at ${nearest(strikeBps) / 100}%`;
const clock = (seconds: number) =>
  `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
const RESULT = { pass: "pass", fail: "**fail**", "not measured": "**not measured**" } as const;

export function verdict(s: Section): string {
  const count = (x: Gate["status"]) => s.gates.filter((g) => g.status === x).length;
  return `${count("pass")} of ${s.gates.length} gates pass, ${count("fail")} fail, ${count("not measured")} not measured`;
}

const gateTable = (s: Section) =>
  table(
    ["Gate", "Value", "Limit", "Result", "Counted on"],
    s.gates.map((g) => [
      g.name,
      show(g, g.value),
      `${g.rule} ${show(g, g.limit)}`,
      RESULT[g.status],
      g.basis,
    ]),
  );

const decidedTable = (sections: Section[]) =>
  table(
    ["Stocks", "Markets", "Decided at 9:30, of those with a winner", "Decided at 9:30, of all"],
    sections.flatMap((s) =>
      [
        [nearName(s.strikeBps), s.decided.above] as const,
        ...(s.edgeBps.length > 0 ? [["RANGE", s.decided.range] as const] : []),
      ].map(([kind, x]) => [
        s.stocks.length > 5 ? `all ${s.stocks.length}` : s.stocks.join(", "),
        kind,
        x.resolved === 0
          ? "no data"
          : `${percent(x.decided / x.resolved)} (${x.decided} of ${x.resolved})`,
        x.markets === 0
          ? "no data"
          : `${percent(x.decided / x.markets)} (${x.decided} of ${x.markets})`,
      ]),
    ),
  );

const stockTable = (s: Section) =>
  table(
    ["Stock", "Listed", "Refused", "Markets not opened", "Day voids", "ABOVE ties", "RANGE ties"],
    s.byStock.map((x) => {
      const refused = Object.entries(x.refused);
      const listed = x.tokenDays - refused.reduce((n, [, k]) => n + k, 0);
      const rate = ({ ties: n, markets }: { ties: number; markets: number }) =>
        markets === 0 ? "" : `${percent(n / markets)} (${n} of ${markets})`;
      return [
        s.stocks.includes(x.ticker) ? `**${x.ticker}**` : x.ticker,
        `${listed} of ${x.tokenDays}`,
        refused.map(([why, k]) => `${k} \`${why}\``).join(", "),
        String(x.skippedMarkets),
        Object.entries(x.dayVoids)
          .map(([why, on]) => `\`${why}\` ${on.join(", ")}`)
          .join("; "),
        rate(x.above),
        rate(x.range),
      ];
    }),
  );

const WORDS = ["", "", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
/** "About one market in eight ends void", for the summary. */
function voidSentence(
  { voids: { markets, voided } }: Section,
  longer: Longer | null,
): string | null {
  if (voided === 0) return null;
  const every = Math.round(markets / voided);
  const often =
    every < 2 ? "Most markets end void" : `About one market in ${WORDS[every] ?? every} ends void`;
  return `${often} with the launch profile: ${voided} of ${markets} in this window${longer ? `, and ${longer.voids.voided} of ${longer.voids.markets} on all ${longer.window.days} days` : ""}. A void market has no winner. Its fees go back to the traders, and after a tie or a corporate action its shares pay their opening prices.`;
}

const cents = (x: number) => Math.abs(x).toFixed(2);
/** "NVDA, TSLA and PLTR" */
const and = (names: readonly string[]) =>
  [names.slice(0, -1).join(", "), names.at(-1)].filter(Boolean).join(" and ");
const span = (a: string, b: string) => (a === b ? a : `${a} to ${b}`);

/** "on 66 of the 95 days, and on average 1.17 USDG a day" */
const lost = ({ days, down, average }: PoolDays) =>
  `on ${down} of the ${days} days, and on average ${average < 0 ? "" : "it gained "}${cents(average)} USDG a day`;

/** Others than the team may deposit, so the report says what the simulation of the launch profile found. What the site, the
 *  API and the MCP server show has to come from here. */
function poolText({ simulated, stocks, budget }: Section, r: Report): string[] {
  if (!simulated) return [];
  const { atStake, base, others } = simulated;
  const starts =
    "The team starts the pool, and others may add to it up to a cap. Whoever deposits can lose money, up to all of it: the pool takes the other side of every trade.";
  if (base.days === 0)
    return [`${starts} There is no simulation of the launch profile on this data.`];
  const { days } = base;
  const { chain, window, source } = r;
  const { id } = source.dataset;
  // The sentence of Robinhood Chain is older than this and is quoted word for word elsewhere.
  const where =
    chain.id === ROBINHOOD.id
      ? ""
      : ` on ${chain.name} (${window.from} to ${window.end}, ${and(stocks)}, ${usdg(budget)} a market)`;
  const downs = others.map((x) => x.down).sort(ascending);
  const averages = others.map((x) => x.average).sort(ascending);
  const [worst, best] = [averages[0] ?? 0, averages.at(-1) ?? 0];
  const range =
    best < 0
      ? `it lost ${span(cents(best), cents(worst))} USDG a day on average`
      : `its average day was between ${worst.toFixed(2)} and ${best.toFixed(2)} USDG`;
  return [
    `${starts} In our simulation of ${days} past trading days${where} with one skilled trader, the pool lost money ${lost(base)}. At most ${atStake} USDG a day were at stake: the budgets of a day's markets, whatever the size of the pool.`,
    `The simulated trader sees every update of the price feed at once and trades each market whenever its price is off by more than the fee and the gas. With other assumptions (no cost for gas, 0.50 USDG for each trade, or random trades by others of five times the budgets) the pool lost money on ${span(String(downs[0]), String(downs.at(-1)))} of the ${days} days, and ${range}. To repeat it, with the dataset named at the end: \`bun run replay simulate ${id} launch\`. It is a simulation on days that are over and says nothing about other days.`,
    ...longerPool(r.longer),
  ];
}

const AFTER_THE_RESULT =
  "**The limit for ABOVE markets in the tie zone was set after the result was known.** The window to 2026-12-21 showed 12.4% for this template. The limit until then was 10%, and the template would have failed it. On 2026-12-24 the limit for this template alone was replaced by a rule.";
const longerPool = (l: Longer | null): string[] =>
  l?.simulated
    ? [
        `**On all ${l.window.days} trading days** that ${and(l.stocks)} have on this chain (${l.window.from} to ${l.window.end}), with the same markets and the same trader, the pool lost money ${lost(l.simulated.base)}.`,
      ]
    : [];

/** What the gate for ties would say on the longer window, and why the model expects so few of them. */
function longerTies(
  l: Longer | null,
  stocks: readonly string[],
  byStock: readonly TieRow[],
): string[] {
  if (!l || l.aboveTies.value === null) return [];
  const { value, limit, basis, status } = l.aboveTies;
  const known = stocks.flatMap((t) => {
    const share = FIVE_YEAR_TIES[t];
    const model = byStock.find((s) => s.ticker === t)?.expected;
    if (share === undefined || model === undefined) return [];
    return [`${t} ${percent(share)} and ${percent(model)}`];
  });
  return [
    `- **On all ${l.window.days} trading days** (${l.window.from} to ${l.window.end}) the same gate has ${percent(value)} (${basis.split(";")[0]}) against at most ${percent(limit)}, and ${status === "pass" ? "passes" : "**would fail**"}. The launch check asks for the last 30 days, so the gate counts those. The limit for fewer markets is wider, because chance moves their share more.`,
    `- What the model leaves out: it takes a day's move for normally distributed, with the volatility set for the opening prices, and some stocks stay near their last close more often. How often each closed within the tie zone of the day before on the 1,157 trading days to 2026-08-07, before all of this data, and what the model expects: ${known.join(", ")} (\`docs/measurements/2026-12-25-base-feeds.md\`). The limit was not changed for that.`,
  ];
}

/** How the limit for ties was found, for a profile whose limit is the rule alone. */
function tieText({ ties, stocks }: Section, { chain, longer }: Report): string[] {
  if (!ties?.isLimit) return [];
  const { expected, standardError, limit, byStock } = ties;
  // More than two of the stock's own standard errors above what is expected of it.
  const high = byStock.filter(
    (s) =>
      s.ties > s.markets * s.expected + 2 * Math.sqrt(s.markets * s.expected * (1 - s.expected)),
  );
  const history =
    chain.id === ROBINHOOD.id
      ? AFTER_THE_RESULT
      : `**The rule for the limit for ABOVE markets in the tie zone is older than this data.** It was decided on 2026-12-24 for ${ROBINHOOD.name}, after a window there had shown 12.4% against the 10% of before. No price on ${chain.name} had been read by then.`;
  return [
    history,
    [
      `- The rule: the share that the volatility model expects, plus two standard errors, rounded up to a whole percent. Here ${percent(expected)} plus two times ${percent(standardError)}, so ${percent(limit)}. It uses the template's strike, each stock's configured volatility, the tie zone's width and the number of markets, not how the markets ended.`,
      "- Why 10% does not fit: the expected share alone is above it. The strike is the listing's price, and the close is most likely to lie near that.",
      "- What the gate can show: with so few markets it only catches a large problem.",
      `- Expected and found: ${byStock.map((s) => `${s.ticker} ${percent(s.expected)} and ${s.markets === 0 ? "no market" : `${percent(s.ties / s.markets)} (${s.ties} of ${s.markets})`}`).join(", ")}.`,
      ...high.map(
        (s) =>
          `- **To be watched: ${s.ticker}.** ${s.ties} of its ${s.markets} markets ended in the tie zone, clearly above the expected ${percent(s.expected)}.`,
      ),
      ...longerTies(longer, stocks, byStock),
    ].join("\n"),
  ];
}

/** How exact the settlement prices were, and what that does not show. */
function distanceText({ closeDistance: c }: Report): string[] {
  if (!c) return [];
  const { stockDays: n, largest: l } = c;
  const upper = 1 - 0.05 ** (1 / c.withWinner);
  return [
    "## The settlement price against the exchange's closing price",
    [
      `- A market settles on the feed's last round at or before the bell, not on the exchange's closing price. On ${n} stock days on Base (${and(c.stocks)}, the 95 trading days to 2026-12-23) the two were within ${percent2(c.within95)} of each other on 95% of the days.`,
      `- **The largest distance was ${percent2(l.share)}:** ${l.ticker} on ${l.iso}. The price rose fast into the bell, and the feed's next round came one second after it.`,
      `- **On ${c.otherSide} of the ${c.withWinner} stock days with a winner did the closing price lie on the other side of the strike than the winner.** That still allows a true rate of up to ${percent(upper)} (95%, if the days were independent), and more because the stocks move together on one day.`,
      `- What a distance means: a day has a winner once the feed's round lies more than 0.5% from the strike, so a distance just over 0.5% is enough for the closing price to lie on the other side. Over about 1% it can contradict the winner by more than the tie zone. ${c.overHalfPercent} of the ${n} stock days were over 0.5%, ${c.overOnePercent} over 1%. On ${c.tiesOtherSide} of the ${c.ties} ties the two prices lay on different sides, and those markets were void.`,
      "- The figures, the method and the source of the closing prices are in `docs/measurements/2026-12-25-base-feeds.md`. No gate counts them.",
    ].join("\n"),
  ];
}

/** The step of the strikes and the volatility of each stock, for a profile that names its stocks. */
function settingsText({ profile, settings }: Section): string[] {
  const own = Object.entries(settings);
  if (profile !== "launch" || own.length === 0) return [];
  return [
    `Step of the strike and volatility for the opening prices: ${own.map(([t, x]) => `${t} ${(Number(x.tickPrice8) / 1e8).toFixed(2)} and ${x.volBps / 100}%`).join(", ")}.`,
  ];
}

const TITLE: Record<Reported, string> = {
  launch: "The launch profile",
  production: "The production profile",
};

export function renderReport(r: Report): string {
  const { window: w, source, rounds } = r;
  const parts = [
    `# Settlement replay${r.chain.id === ROBINHOOD.id ? "" : ` on ${r.chain.name}`}: ${w.days} trading days to ${w.end}`,
    `Every trading day from ${w.from} to ${w.end} was listed and settled again, from the Chainlink rounds and token states recorded on chain ${r.chain.id}. It was done twice, by the contracts and by a separate reference in TypeScript, and the two are compared value by value.`,
    r.sections
      .map((s) => {
        const late =
          s.ties?.isLimit && r.chain.id === ROBINHOOD.id
            ? " The limit of one gate was set after its result was seen."
            : "";
        return `- **${TITLE[s.profile]}:** ${verdict(s)}.${late}`;
      })
      .join("\n"),
    ...r.sections.flatMap((s) => (s.profile === "launch" ? (voidSentence(s, r.longer) ?? []) : [])),
    "A gate without data does not pass. Early closes are left out, because the keeper does not list them.",
    ...r.sections.flatMap((s) => poolText(s, r)),
  ];
  for (const s of r.sections)
    parts.push(
      `## ${TITLE[s.profile]}`,
      `${template(s)}, ${usdg(s.budget)} for each market. The gates are counted on ${s.stocks.join(", ")}.`,
      ...settingsText(s),
      gateTable(s),
      ...tieText(s, r),
      "By stock (in bold: those that the gates are counted on):",
      stockTable(s),
    );
  parts.push(
    "## What is known when trading ends",
    "For information. Trading ends when the session opens, at 9:30 New York time; the result follows after the close at 16:00. A market is decided at 9:30 when the feed's last round then lies outside the tie zone and gives the winner that the bell gives. No round before the bell can give the result of a market that ends in the tie zone, so the rate is shown for the markets with a winner and for all of them.",
    decidedTable(r.sections),
    "## The feeds",
    [
      `- Age of the close round at the bell: median ${clock(rounds.ageAtBell.median)}, 95% within ${clock(rounds.ageAtBell.p95)}, longest ${clock(rounds.ageAtBell.longest)} (${rounds.ageAtBell.longestOn}). The limit is 24 h 15 min.`,
      `- Moves between two rounds: median ${rounds.steps.median.toFixed(0)} bps, 95% within ${rounds.steps.p95.toFixed(0)} bps, largest ${rounds.steps.largest.toFixed(0)} bps, over ${rounds.steps.count} moves. The tie zone reaches 50 bps to each side.`,
      `- Changes of a feed's aggregator in the window: ${rounds.phaseChanges}.`,
    ].join("\n"),
    ...distanceText(r),
    "## Not measured",
    [
      ...r.notMeasured,
      ...(r.unknownTokenDays.length > 0
        ? [`Corporate actions and pauses on ${r.unknownTokenDays.join(", ")}.`]
        : []),
    ]
      .map((x) => `- ${x}`)
      .join("\n"),
    "## What this report is about",
    [
      `- Dataset \`${source.dataset.id}\`: sha256 of its \`manifest.json\` \`${source.dataset.manifestSha256}\`. That file holds the hash of every other one.`,
      ...(r.longer
        ? [
            `- The longer window: dataset \`${r.longer.dataset.id}\`, sha256 of its \`manifest.json\` \`${r.longer.dataset.manifestSha256}\`.`,
          ]
        : []),
      `- Contracts: commit \`${source.contracts.commit}\`, tree of \`contracts/src\` \`${source.contracts.tree}\` (\`git rev-parse <commit>:contracts/src\`).`,
      `- To repeat it: put the dataset into \`replay/datasets/${source.dataset.id}\`, then \`bun run replay run ${source.dataset.id} launch\`${r.sections.length > 1 ? ", the same with `production`," : ""} and \`bun run replay report ${source.dataset.id}${r.longer ? ` --beside ${r.longer.dataset.id}` : ""}\`.`,
    ].join("\n"),
  );
  // The texts are written with the coin of Robinhood Chain.
  return `${parts.join("\n\n")}\n`.replaceAll("USDG", r.chain.coin);
}
