// How exact a settlement price is: `bun run apps/replay/src/precision.ts <dataset id>...` writes the figures and the list of
// short dips as Markdown. A market settles on the feed's last round at or before the bell. This compares that round with the
// exchange's official close, and lists the moves of the feed that were soon taken back, because one of them at the bell would
// be the settlement price.
//
// The official closes are not ours to publish, so they are read from files outside the repository and only the differences
// are written. They come from Yahoo Finance's public chart data, without a key. For each ticker:
//   curl -A Mozilla/5.0 "https://query1.finance.yahoo.com/v8/finance/chart/NVDA?range=1y&interval=1d" -o replay/out/closes/NVDA.json
// Minute prices, if there are any, tell whether a dip was the market's. They exist for the last 30 days only, 7 days a call:
//   ...chart/NVDA?period1=<from>&period2=<to>&interval=1m&includePrePost=true  ->  replay/out/closes/NVDA-<from>.json
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { settlement } from "@closari/core";
import { readDataset, verifyDataset } from "./dataset.ts";
import { RULES, replay } from "./reference.ts";
import { PROFILES } from "./settings.ts";
import type { Dataset } from "./types.ts";

export type Price = { ts: number; price: number };
/** A move away from the round before it, of which at least two thirds were taken back within WITHIN seconds of its start. */
export type Dip = { from: number; peak: number; back: number; move: number; prices: number[] };
const WITHIN = 900;

/** Every such move of at least `least` (0.01 is 1%), the earliest one first. They do not overlap. */
export function dips(rounds: readonly Price[], least: number): Dip[] {
  const out: Dip[] = [];
  let i = 0;
  while (i < rounds.length - 2) {
    const before = (rounds[i] as Price).price;
    const start = (rounds[i + 1] as Price).ts;
    const near = (k: number) => k < rounds.length && (rounds[k] as Price).ts - start <= WITHIN;
    const moved = (k: number) => (rounds[k] as Price).price / before - 1;
    let best: { peak: number; back: number } | null = null;
    for (let j = i + 1; near(j); j++) {
      const m = moved(j);
      if (Math.abs(m) < least || (best && Math.abs(m) <= Math.abs(moved(best.peak)))) continue;
      for (let k = j + 1; near(k); k++)
        if (moved(k) * Math.sign(m) <= Math.abs(m) / 3) {
          best = { peak: j, back: k };
          break;
        }
    }
    if (!best) {
      i += 1;
      continue;
    }
    const { peak, back } = best;
    const away = (k: number) => moved(k) * Math.sign(moved(peak)) >= least / 2;
    let from = i + 1;
    while (!away(from)) from += 1;
    const at = (k: number) => rounds[k] as Price;
    out.push({
      from: at(from).ts,
      peak: at(peak).ts,
      back: at(back).ts,
      move: moved(peak),
      prices: [before, at(peak).price, at(back).price],
    });
    i = back;
  }
  return out;
}

type Session = { iso: string; openTs: number; closeTs: number };
const PLACES = ["regular hours", "last half hour", "hour after the bell", "other times"] as const;
export type Place = (typeof PLACES)[number];
export function placeOf(ts: number, sessions: readonly Session[]): Place {
  const s = sessions.find((x) => ts >= x.openTs && ts < x.closeTs + 3_600);
  if (!s) return "other times";
  if (ts >= s.closeTs) return "hour after the bell";
  return ts >= s.closeTs - 1_800 ? "last half hour" : "regular hours";
}

export type TokenDay = {
  ticker: string;
  iso: string;
  /** The settlement price against the official close times the token's multiplier; 0.01 is 1%. */
  gap: number;
  /** Against the rounds directly before and after it. */
  before: number;
  after: number | null;
  settled: "tie" | "yes" | "no";
  /** What the official close gives on the same strike. */
  official: "tie" | "yes" | "no";
  /** The side of the strike on which the official close lies, tie zone or not. */
  side: "yes" | "no";
  /** The side of the strike on which the settlement price lies, tie zone or not. */
  own: "yes" | "no";
  /** The day voided as a whole: it has no winner, whatever the prices say. */
  dayVoid: boolean;
  age: number;
};

/** The feed's rounds as the proxy serves them now: those of its newest phase. */
export const served = (d: Dataset, ticker: string): Price[] => {
  const all = d.rounds[ticker] ?? [];
  const phase = settlement.phaseOf((all.at(-1) as settlement.Round).roundId);
  return all
    .filter((r) => settlement.phaseOf(r.roundId) === phase)
    .map((r) => ({ ts: r.updatedAt, price: Number(r.answer) / 1e8 }));
};

/** Every listed day that ended with a close round and no void of the whole day, on the launch profile's one market. */
export function tokenDays(d: Dataset, closes: Record<string, Map<string, number>>): TokenDay[] {
  const out: TokenDay[] = [];
  for (const r of replay(d, RULES, PROFILES.launch)) {
    if ("refused" in r || r.close.roundId === "0") continue;
    const { ticker, iso } = r;
    const close = closes[ticker]?.get(iso);
    const state = d.tokens[ticker]?.find((t) => t.iso === iso)?.settlement;
    if (close === undefined || !state || state === "unknown")
      throw new Error(`${ticker} ${iso}: no official close or no multiplier`);
    const all = d.rounds[ticker] ?? [];
    const own = all.findIndex((x) => String(x.roundId) === r.close.roundId);
    const price = (k: number) => Number(all[k]?.answer) / 1e8;
    const official = close * (Number(state.uiMultiplier) / 1e18);
    const market = r.above[0];
    const band = d.manifest.tickers.find((t) => t.ticker === ticker)?.tieBandBps ?? 0;
    const strike = BigInt(market?.strike8 ?? 0);
    const result = (price8: bigint) => {
      if (settlement.tieZone(price8, strike, band)) return "tie" as const;
      return price8 > strike ? ("yes" as const) : ("no" as const);
    };
    const official8 = BigInt(Math.round(official * 1e8));
    const bell = d.sessions.find((s) => s.iso === iso)?.closeTs ?? 0;
    out.push({
      ticker,
      iso,
      gap: price(own) / official - 1,
      before: price(own) / price(own - 1) - 1,
      after: own + 1 < all.length ? price(own + 1) / price(own) - 1 : null,
      settled: result(BigInt(r.close.price8)),
      official: result(official8),
      side: official8 > strike ? "yes" : "no",
      own: BigInt(r.close.price8) > strike ? "yes" : "no",
      dayVoid: r.close.dayVoid !== "NONE",
      age: bell - (all[own]?.updatedAt ?? 0),
    });
  }
  return out;
}

// ------------------------------------------------------------------ the files with the official prices

type Chart = {
  chart: {
    result?: {
      timestamp?: number[];
      indicators: {
        quote: { close?: (number | null)[]; high?: (number | null)[]; low?: (number | null)[] }[];
      };
    }[];
  };
};
const chartOf = (file: string) =>
  (JSON.parse(readFileSync(file, "utf8")) as Chart).chart.result?.[0];
const NEW_YORK = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/New_York",
  dateStyle: "short",
  timeStyle: "medium",
});
const inNewYork = (ts: number) => NEW_YORK.format(new Date(ts * 1_000));

export function closesOf(file: string): Map<string, number> {
  const c = chartOf(file);
  const close = c?.indicators.quote[0]?.close ?? [];
  return new Map(
    (c?.timestamp ?? []).flatMap((ts, i) => {
      const price = close[i];
      return price ? [[inNewYork(ts).slice(0, 10), price] as const] : [];
    }),
  );
}
type Bars = Map<number, [low: number, high: number]>;
function barsOf(dir: string, ticker: string): Bars {
  const out: Bars = new Map();
  for (const f of readdirSync(dir).filter((x) => new RegExp(`^${ticker}-\\d+\\.json$`).test(x))) {
    const c = chartOf(join(dir, f));
    const q = c?.indicators.quote[0];
    (c?.timestamp ?? []).forEach((ts, i) => {
      const [low, high] = [q?.low?.[i], q?.high?.[i]];
      if (low && high) out.set(ts - (ts % 60), [low, high]);
    });
  }
  return out;
}
/** How far a price lies outside what the market traded at in that minute and the three before; null without a trade. */
export function outside(bars: Bars, ts: number, price: number): number | null {
  const minute = ts - (ts % 60);
  const seen = [0, 60, 120, 180].flatMap((s) => bars.get(minute - s) ?? []);
  if (seen.length === 0) return null;
  return Math.max(price / Math.max(...seen) - 1, 1 - price / Math.min(...seen), 0);
}

// ------------------------------------------------------------------ the text

const pct = (x: number, digits = 2) => `${(100 * x).toFixed(digits)}%`;
const quantile = (sorted: readonly number[], q: number) =>
  sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * q) - 1)] ?? 0;
const table = (head: string[], rows: string[][]) =>
  [head, head.map(() => "---"), ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n");

function main(ids: string[]): number {
  const root = join(import.meta.dir, "../../..");
  const dir = join(root, "replay/out/closes");
  if (ids.length === 0 || !existsSync(dir)) {
    console.error(
      "usage: bun run apps/replay/src/precision.ts <dataset id>..., with the prices in replay/out/closes",
    );
    return 1;
  }
  const days: TokenDay[] = [];
  // For each size on its own: a small move can hide in a large one, and the other way round.
  const SIZES = [0.01, 0.02, 0.03];
  const found: { least: number; ticker: string; dip: Dip; place: Place }[] = [];
  const minutes = { compared: 0, without: 0, outside: 0 };
  let halfHours = 0;
  const away = { "1": 0, "2": 0 };
  const seen = new Set<string>();
  const sources: string[] = [];
  for (const id of ids) {
    const place = join(root, "replay/datasets", id);
    const { errors } = verifyDataset(place);
    if (errors.length > 0) throw new Error(`${id}: ${errors[0]}`);
    const whole = readDataset(place);
    const hash = new Bun.CryptoHasher("sha256").update(readFileSync(join(place, "manifest.json")));
    sources.push(`- \`${id}\`: sha256 of its \`manifest.json\` \`${hash.digest("hex")}\``);
    // A stock counts once, from the first dataset that has it.
    const tickers = whole.manifest.tickers.filter((t) => !seen.has(t.ticker));
    for (const t of tickers) seen.add(t.ticker);
    const d: Dataset = { ...whole, manifest: { ...whole.manifest, tickers } };
    const closes = Object.fromEntries(
      tickers.map(({ ticker }) => [ticker, closesOf(join(dir, `${ticker}.json`))]),
    );
    const mine = tokenDays(d, closes);
    days.push(...mine);
    halfHours += mine.length;
    const listedFrom = d.blocks[0]?.listing.ts ?? 0;
    for (const { ticker } of tickers) {
      const rounds = served(d, ticker).filter((r) => r.ts >= listedFrom);
      for (const least of SIZES)
        for (const dip of dips(rounds, least))
          found.push({ least, ticker, dip, place: placeOf(dip.from, d.sessions) });
      for (const [key, least] of [
        ["1", 0.01],
        ["2", 0.02],
      ] as const)
        for (const { from, back } of dips(rounds, least))
          for (const s of d.sessions.filter((x) => x.listed))
            away[key] += Math.max(0, Math.min(back, s.closeTs) - Math.max(from, s.closeTs - 1_800));
      const bars = barsOf(dir, ticker);
      const start = Math.min(...bars.keys());
      const states = d.tokens[ticker] ?? [];
      for (const { ts, price } of bars.size > 0 ? rounds.filter((r) => r.ts >= start + 180) : []) {
        // The multiplier of the last day that was settled by then: the feed follows a change within an hour.
        const i = d.blocks.findLastIndex((b) => b.settlement.ts <= ts);
        const state = states[Math.max(i, 0)]?.settlement;
        const m = state && state !== "unknown" ? Number(state.uiMultiplier) / 1e18 : 1;
        const o = outside(bars, ts, price / m);
        if (o === null) minutes.without += 1;
        else {
          minutes.compared += 1;
          if (o > 0.005) minutes.outside += 1;
        }
      }
    }
  }

  const stocks = [...seen];
  const row = (name: string, of: TokenDay[]) => {
    const gaps = of.map((x) => Math.abs(x.gap)).sort((a, b) => a - b);
    const worst = of.reduce((a, b) => (Math.abs(b.gap) > Math.abs(a.gap) ? b : a));
    return [
      name,
      String(of.length),
      pct(quantile(gaps, 0.5)),
      pct(quantile(gaps, 0.95)),
      `${pct(Math.abs(worst.gap))} (${worst.ticker} ${worst.iso})`,
      String(gaps.filter((x) => x > 0.005).length),
    ];
  };
  const ended = days.filter((x) => !x.dayVoid);
  const won = ended.filter((x) => x.settled !== "tie");
  const wrong = won.filter((x) => x.settled !== x.side);
  const ties = ended.filter((x) => x.settled === "tie");
  const beside = (of: (x: TokenDay) => number | null) => {
    const v = days
      .flatMap((x) => of(x) ?? [])
      .map(Math.abs)
      .sort((a, b) => a - b);
    return `median ${pct(quantile(v, 0.5))}, 95% within ${pct(quantile(v, 0.95))}, largest ${pct(v.at(-1) ?? 0)}`;
  };
  const upper = 1 - 0.05 ** (1 / won.length);
  const count = (least: number, place?: Place) =>
    String(found.filter((x) => x.least === least && (!place || x.place === place)).length);
  const parts = [
    "## The settlement price against the official close",
    table(
      ["Stock", "Token-days", "Median", "95% within", "Largest", "Over 0.5%"],
      [
        ...stocks.map((t) =>
          row(
            t,
            days.filter((x) => x.ticker === t),
          ),
        ),
        row("**All**", days),
      ],
    ),
    [
      `- **The official close lay on the other side of the strike than the winner on ${wrong.length} of the ${won.length} stock days with a winner.**${wrong.length === 0 ? ` That still allows a true rate of ${pct(upper, 1)} (95%, if the days were independent), and more because the stocks move together on one day.` : ` ${wrong.map((x) => `${x.ticker} ${x.iso}`).join(", ")}.`}`,
      `- ${ties.length} stock days ended in a tie, and ${days.length - ended.length} voided as a whole. On ${ties.filter((x) => x.own !== x.side).length} of the ties the two prices lay on different sides of the strike, which is what the tie zone is for. ${ties.filter((x) => x.official !== "tie").length} of the ties are none by the official close, and ${won.filter((x) => x.official === "tie").length} of the days with a winner would be one by it.`,
      `- The close round against the round before it: ${beside((x) => x.before)}.`,
      `- Against the round after it: ${beside((x) => x.after)}.`,
      `- Largest distances: ${[...days]
        .sort((a, b) => Math.abs(b.gap) - Math.abs(a.gap))
        .slice(0, 5)
        .map(
          (x) =>
            `${x.ticker} ${x.iso} ${x.gap > 0 ? "+" : ""}${pct(x.gap)} (round ${Math.round(x.age / 60)} min before the bell)`,
        )
        .join(", ")}.`,
    ].join("\n"),
    "## Short dips and spikes",
    "A move of the feed away from the round before it, of which at least two thirds were taken back within 15 minutes of its start. Most of those in regular hours are swings of a real market soon after the open.",
    table(
      ["At least", "All", ...PLACES],
      SIZES.map((least) => [pct(least, 0), count(least), ...PLACES.map((p) => count(least, p))]),
    ),
    `In the last half hour before the bell the price stood away by such a move of 1% or more for ${away["1"]} s, and by one of 2% or more for ${away["2"]} s, of ${halfHours * 1_800} s.`,
    ...(minutes.compared > 0
      ? [
          `Where minute prices of the market were at hand, ${minutes.compared} rounds could be held against what the market traded at in that minute and the three before: ${minutes.outside} lay more than 0.5% outside of it. For ${minutes.without} rounds there was no trade to compare with, most of them at night.`,
        ]
      : []),
    "Every one of 1% or more, New York time:",
    table(
      ["Stock", "From", "Peak", "Back", "Move", "Before, peak, back", "When"],
      found
        .filter((x) => x.least === 0.01)
        .sort((a, b) => a.dip.from - b.dip.from)
        .map(({ ticker, dip, place }) => [
          ticker,
          inNewYork(dip.from),
          inNewYork(dip.peak).slice(11),
          inNewYork(dip.back).slice(11),
          `${dip.move > 0 ? "+" : ""}${pct(dip.move)}`,
          dip.prices.map((x) => x.toFixed(2)).join(", "),
          place,
        ]),
    ),
    "## Data",
    sources.join("\n"),
  ];
  console.log(parts.join("\n\n"));
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
