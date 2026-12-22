// The replay report (M8 spec §6.6): every gate with its value, limit and result, for the launch profile and for the
// production one. A number that has no data behind it is "not measured", and a gate without a number is not passed.
import { type calendar, settlement } from "@closari/core";
import { RULES, replay } from "./reference.ts";
import { PROFILES, type Profile } from "./settings.ts";
import type { Dataset, DayResult, Expected, Outcome } from "./types.ts";

type Listed = DayResult & Exclude<Expected, { refused: string }>;
const isListed = (r: DayResult): r is Listed => !("refused" in r);

/** One comparison of the contracts with the reference, or why there is none that counts. */
export type Mismatches = { count: number; tokenDays: number } | { missing: string };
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
/** `resolved`: the markets that have a winner. `decided`: those whose winner the feed already gave at that time. */
export type Decided = { minutesBefore: number; markets: number; resolved: number; decided: number };
export type StockRow = {
  ticker: string;
  tokenDays: number;
  refused: Record<string, number>;
  dayVoids: Record<string, string[]>;
  skippedMarkets: number;
  above: { markets: number; ties: number };
  range: { markets: number; ties: number };
};
export type Section = {
  profile: Profile;
  /** The stocks that the gates are counted on. */
  stocks: string[];
  strikeBps: readonly number[];
  edgeBps: readonly number[];
  budget: string;
  gates: Gate[];
  halt: { above: Decided[]; range: Decided[]; recommendation: "15:50" | "15:30" };
  byStock: StockRow[];
};
export type Report = {
  format: 1;
  window: { from: string; end: string; days: number };
  source: Source;
  /** Whether every gate of the profile passed. */
  passed: Record<Profile, boolean>;
  sections: Section[];
  rounds: {
    /** Seconds from the close round to the bell, on every listed day with a close round. */
    ageAtBell: { median: number; p95: number; longest: number; longestOn: string };
    /** Moves from one round to the next, in basis points. */
    steps: { count: number; median: number; p95: number; largest: number };
    phaseChanges: number;
  };
  /** Token-days whose token state could not be read. */
  unknownTokenDays: string[];
  notMeasured: string[];
};

/** The bps of the strikes and edges that the halt question looks at. */
const NEAR_BPS = 150;
/** The bell is at 16:00 on every listed day, so these are 15:50, the halt of the contracts, and 15:30. */
const HALTS = [10, 30];
const DECIDED_LIMIT = 0.95;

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
    const [above, range] = [r.above.map((m) => m.outcome), [r.range.outcome]];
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

/** For the strikes nearest to the reference and for the range: how many winners the last round before a halt gave. */
function decidedBefore(
  d: Dataset,
  profile: Profile,
  rows: Listed[],
  minutesBefore: number,
): { above: Decided; range: Decided } {
  const near = PROFILES[profile].strikeBps.flatMap((b, i) => (Math.abs(b) === NEAR_BPS ? [i] : []));
  const none = { minutesBefore, markets: 0, resolved: 0, decided: 0 };
  const [above, range] = [{ ...none }, { ...none }];
  for (const r of rows) {
    if (r.close.dayVoid !== "NONE") continue;
    const at = bellOf(d, r.iso) - minutesBefore * 60;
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
    count(range, "RANGE", r.range.edges8, r.range.outcome);
  }
  return { above, range };
}

const sessionOf = (d: Dataset, iso: string) =>
  d.sessions.find((s) => s.iso === iso) as calendar.Session;
const bellOf = (d: Dataset, iso: string): number => sessionOf(d, iso).closeTs;

/** Both rates above 95%: the last minutes trade on results that are already known. Counted on the markets that have a
 *  winner, because no round before the bell can give the result of a market that ties. */
export function haltAdvice(above: Decided, range: Decided): "15:50" | "15:30" {
  const known = ({ decided, resolved }: Decided) =>
    resolved > 0 && decided / resolved > DECIDED_LIMIT;
  return known(above) && known(range) ? "15:30" : "15:50";
}

function section(
  d: Dataset,
  profile: Profile,
  mismatches: { logic: Mismatches; fork: Mismatches },
): Section {
  const { strikeBps, edgeBps, budget, stocks: chosen, aboveTieLimit } = PROFILES[profile];
  const all = replay(d, RULES, PROFILES[profile]);
  const stocks = chosen ?? d.manifest.tickers.map((t) => t.ticker);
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
  const compared = (m: Mismatches) =>
    "missing" in m
      ? { value: null, basis: m.missing }
      : { value: m.count, basis: `${m.tokenDays} token-days, every value` };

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
      limit: aboveTieLimit,
      value: share(aboveTies, aboveOf),
      basis: `${aboveTies} of ${aboveOf} markets`,
    }),
    gate({
      id: "range-ties",
      name: "RANGE markets void in the tie zone",
      rule: "at most",
      unit: "share",
      limit: 0.3,
      value: share(rangeTies, rangeOf),
      basis: `${rangeTies} of ${rangeOf} markets`,
    }),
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
      name: "The same on a fork of the chain, with the real feeds and tokens",
      rule: "at most",
      unit: "count",
      limit: 0,
      ...compared(mismatches.fork),
    }),
    gate({
      id: "pool-loss-above-budget",
      name: "Simulated markets that cost the pool more than their budget",
      rule: "at most",
      unit: "count",
      limit: 0,
      value: null,
      basis: "the trading simulation is not built yet",
    }),
  ];
  const at = HALTS.map((m) => decidedBefore(d, profile, listed, m));
  const [now] = at as [{ above: Decided; range: Decided }];
  return {
    profile,
    stocks,
    strikeBps,
    edgeBps,
    budget: String(budget),
    gates,
    halt: {
      above: at.map((x) => x.above),
      range: at.map((x) => x.range),
      recommendation: haltAdvice(now.above, now.range),
    },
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

/** The launch profile comes before the production one. */
const ORDER: Profile[] = ["launch", "production"];

export function buildReport(
  d: Dataset,
  source: Source,
  mismatches: Record<Profile, { logic: Mismatches; fork: Mismatches }>,
): Report {
  const listed = d.sessions.filter((s) => s.listed);
  const sections = ORDER.map((p) => section(d, p, mismatches[p]));
  const passed = Object.fromEntries(
    sections.map((s) => [s.profile, s.gates.every((g) => g.status === "pass")]),
  ) as Report["passed"];
  return {
    format: 1,
    window: { from: listed[0]?.iso ?? "", end: d.manifest.window.end, days: listed.length },
    source,
    passed,
    sections,
    rounds: roundFacts(d),
    unknownTokenDays: Object.entries(d.tokens).flatMap(([ticker, days]) =>
      days
        .filter((t) => t.listing === "unknown" || t.settlement === "unknown")
        .map((t) => `${ticker} ${t.iso}`),
    ),
    notMeasured: [
      "What the pool gains and loses for each market, by fee and budget: this needs the trading simulation.",
      "The bounties and the gas of a day: this needs the trading simulation and the keeper's gas report.",
      "The prices that a void market pays: nobody trades in the logic replay.",
      "Whether the pool has room for every market of a day: the replay's pool is made large enough.",
      "The token's price against the share's: no file with share closes was supplied.",
    ],
  };
}

// ------------------------------------------------------------------ the text

const percent = (x: number) => `${(x * 100).toFixed(1)}%`;
const show = (g: Gate, x: number | null) =>
  x === null ? "not measured" : g.unit === "share" ? percent(x) : String(x);
const table = (head: string[], rows: string[][]) =>
  [head, head.map(() => "---"), ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n");
const usdg = (units: string) => `${Number(units) / 1e6} USDG`;
const bps = (list: readonly number[]) =>
  list.map((b) => `${b > 0 ? "+" : "-"}${Math.abs(b) / 100}%`).join(", ");
const clock = (seconds: number) =>
  `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
const HALT_NAME: Record<number, string> = { 10: "15:50", 30: "15:30" };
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

function haltTable(s: Section): string {
  const rows = (kind: string, list: Decided[]) =>
    list.map((x) => [
      kind,
      HALT_NAME[x.minutesBefore] ?? "",
      x.resolved === 0
        ? "no data"
        : `${percent(x.decided / x.resolved)} (${x.decided} of ${x.resolved})`,
      x.markets === 0
        ? "no data"
        : `${percent(x.decided / x.markets)} (${x.decided} of ${x.markets})`,
    ]);
  return table(
    ["Markets", "At", "Decided, of those with a winner", "Decided, of all"],
    [...rows("ABOVE at 1.5%", s.halt.above), ...rows("RANGE", s.halt.range)],
  );
}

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

/** One sentence, whether the profiles agree or not. */
function advice(r: Report): string {
  const times = [...new Set(r.sections.map((s) => s.halt.recommendation))];
  if (times.length > 1)
    return `${r.sections.map((s) => `${s.halt.recommendation} for the ${s.profile} profile`).join(", ")}.`;
  return times[0] === "15:50" ? "stay at 15:50, as the contracts do." : "move to 15:30.";
}

/** What the earlier halt would change, in percentage points of the winners that are decided. */
function haltChange(r: Report): string {
  const rate = (x?: Decided) => (x && x.resolved > 0 ? x.decided / x.resolved : null);
  const points = r.sections
    .flatMap((s) => [s.halt.above, s.halt.range])
    .flatMap(([late, early]) => {
      const [a, b] = [rate(late), rate(early)];
      return a === null || b === null ? [] : [Math.abs(a - b) * 100];
    });
  if (points.length === 0) return "";
  const [least, most] = [Math.min(...points), Math.max(...points)];
  const small =
    most < 5 ? " An earlier halt would leave traders with nearly the same knowledge." : "";
  return `Twenty minutes earlier the rates differ by ${least.toFixed(1)} to ${most.toFixed(1)} percentage points.${small}`;
}

const TITLE: Record<Profile, string> = {
  launch: "The launch profile",
  production: "The production profile",
};

export function renderReport(r: Report): string {
  const { window: w, source, rounds } = r;
  const parts = [
    `# Settlement replay: ${w.days} trading days to ${w.end}`,
    `Every trading day from ${w.from} to ${w.end} was listed and settled again, from the Chainlink rounds and token states recorded on chain 4663. It was done twice, by the contracts and by a separate reference in TypeScript, and the two are compared value by value.`,
    [
      ...r.sections.map((s) => `- **${TITLE[s.profile]}:** ${verdict(s)}.`),
      `- **When trading stops:** ${advice(r)}`,
    ].join("\n"),
    "A gate without data does not pass. Early closes are left out, because the keeper does not list them.",
  ];
  for (const s of r.sections)
    parts.push(
      `## ${TITLE[s.profile]}`,
      `Strikes ${bps(s.strikeBps)}, range edges ${bps(s.edgeBps)}, ${usdg(s.budget)} for each market. The gates are counted on ${s.stocks.join(", ")}.`,
      gateTable(s),
      "By stock (in bold: those that the gates are counted on):",
      stockTable(s),
    );
  parts.push(
    "## When trading stops",
    "The contracts stop trading at 15:50. A market is decided at a time when the feed's last round then lies outside the tie zone and gives the winner that the bell gives. If more than 95% of the winners are decided at 15:50, for the strikes and for the range, the rule is to stop at 15:30 instead. It counts the markets that have a winner: no earlier round can give the result of a market that ends in the tie zone.",
    ...r.sections.flatMap((s) => [`${s.stocks.join(", ")}:`, haltTable(s)]),
    `**Recommendation: ${advice(r)}** ${haltChange(r)}`,
    "## The feeds",
    [
      `- Age of the close round at the bell: median ${clock(rounds.ageAtBell.median)}, 95% within ${clock(rounds.ageAtBell.p95)}, longest ${clock(rounds.ageAtBell.longest)} (${rounds.ageAtBell.longestOn}). The limit is 24 h 15 min.`,
      `- Moves between two rounds: median ${rounds.steps.median.toFixed(0)} bps, 95% within ${rounds.steps.p95.toFixed(0)} bps, largest ${rounds.steps.largest.toFixed(0)} bps, over ${rounds.steps.count} moves. The tie zone reaches 50 bps to each side.`,
      `- Changes of a feed's aggregator in the window: ${rounds.phaseChanges}.`,
    ].join("\n"),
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
      `- Contracts: commit \`${source.contracts.commit}\`, tree of \`contracts/src\` \`${source.contracts.tree}\` (\`git rev-parse <commit>:contracts/src\`).`,
      `- To repeat it: put the dataset into \`replay/datasets/${source.dataset.id}\`, then \`bun run replay run ${source.dataset.id} launch\`, the same with \`production\`, and \`bun run replay report ${source.dataset.id}\`.`,
    ].join("\n"),
  );
  return `${parts.join("\n\n")}\n`;
}
