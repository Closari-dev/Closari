// How often a market with its strike at the price ends in a tie, over a longer time than a feed has:
// `bun run apps/replay/src/tie-rate.ts <dataset id>...` writes the rates and their comparison with the datasets as Markdown.
//
// The rule on each trading day: the strike is the exchange's close of the day before, and the day is a tie when its own close lies
// within the tie zone of that strike (settlement.tieZone, 0.5%). A second count rounds the strike to the stock's step, as a
// listing does. Closes of years ago are adjusted for splits, so they are not the prices of that time: that count therefore
// takes each day's change from today's price level, from 97 places around it.
//
// The closes are Yahoo Finance's, read without a key and not ours to publish: only counts and rates are written.
//   curl -A Mozilla/5.0 "https://query1.finance.yahoo.com/v8/finance/chart/NVDA?range=5y&interval=1d" -o replay/out/closes/NVDA.json
import { join } from "node:path";
import { settlement, strikes } from "@closari/core";
import { readDataset } from "./dataset.ts";
import { closesOf } from "./precision.ts";
import { RULES, replay } from "./reference.ts";
import { expectedTies, PROFILES, volBpsOf } from "./settings.ts";

const TIE_BAND_BPS = 50;
/** A prime number: with 60 of them around a price of 100 only three distances from the step would come up. */
const PLACES = 97;

/** Each day's close as a multiple of the close before it, for the days before `until` (YYYY-MM-DD). */
export function changes(
  closes: ReadonlyMap<string, number>,
  until: string,
): { iso: string; by: number }[] {
  const days = [...closes].filter(([iso]) => iso < until).sort(([a], [b]) => (a < b ? -1 : 1));
  return days
    .slice(1)
    .map(([iso, close], i) => ({ iso, by: close / (days[i] as [string, number])[1] }));
}

const price8 = (x: number) => BigInt(Math.round(x * 1e8));
/** The days that end in the tie zone of the close before. */
export const tiesAtTheClose = (by: readonly number[]): number =>
  by.filter((x) => settlement.tieZone(price8(100 * x), price8(100), TIE_BAND_BPS)).length;

/** The same share with the strike rounded to the step, averaged over prices from 5% under `level` to 5% over it. */
export function shareWithStep(by: readonly number[], level: number, tick8 = 50_000_000n): number {
  let ties = 0;
  for (let i = 0; i < PLACES; i++) {
    const from = level * (0.95 + (0.1 * (i + 0.5)) / PLACES);
    const strike = strikes.strike(price8(from), 0, tick8);
    for (const x of by) if (settlement.tieZone(price8(from * x), strike, TIE_BAND_BPS)) ties += 1;
  }
  return ties / (by.length * PLACES);
}

/** Wilson's interval for `k` of `n`, 95%. */
export function interval(k: number, n: number): [number, number] {
  const z = 1.96;
  const p = k / n;
  const middle = p + (z * z) / (2 * n);
  const half = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  const by = 1 + (z * z) / n;
  return [(middle - half) / by, (middle + half) / by];
}

/** The chance of `k` or more ties when each market has its own chance of one. */
export function atLeast(k: number, chances: readonly number[]): number {
  let of = [1];
  for (const p of chances)
    of = [...of, 0].map((x, i) => x * (1 - p) + (i > 0 ? (of[i - 1] as number) * p : 0));
  return of.slice(k).reduce((a, x) => a + x, 0);
}

// ------------------------------------------------------------------ the text

const pct = (x: number) => `${(100 * x).toFixed(1)}%`;
const table = (head: string[], rows: string[][]) =>
  [head, head.map(() => "---"), ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n");

function main(ids: string[]): number {
  const root = join(import.meta.dir, "../../..");
  if (ids.length === 0) {
    console.error(
      "usage: bun run apps/replay/src/tie-rate.ts <dataset id>..., with the closes in replay/out/closes",
    );
    return 1;
  }
  type Stock = {
    ticker: string;
    markets: number;
    ties: number;
    from: string;
    level: number;
    tick8: bigint;
  };
  const stocks: Stock[] = [];
  for (const id of ids) {
    const d = readDataset(join(root, "replay/datasets", id));
    const rows = replay(d, RULES, PROFILES.launch);
    for (const { ticker, tickPrice8 } of d.manifest.tickers) {
      // A stock counts once, from the earliest dataset named that has it.
      if (stocks.some((s) => s.ticker === ticker)) continue;
      const own = rows.flatMap((r) => (r.ticker === ticker && !("refused" in r) ? [r] : []));
      const ended = own.filter((r) => r.close.dayVoid === "NONE");
      stocks.push({
        ticker,
        markets: ended.length,
        ties: ended.filter((r) => r.above[0]?.outcome === "TIE_ZONE").length,
        from: d.sessions.find((s) => s.listed)?.iso ?? "",
        level: Number(own.at(-1)?.reference.price8) / 1e8,
        tick8: BigInt(tickPrice8),
      });
    }
  }
  // Nothing of the datasets' own days goes into the history.
  const until = stocks.map((s) => s.from).sort()[0] as string;
  const history = stocks.map((s) => {
    const days = changes(closesOf(join(root, "replay/out/closes", `${s.ticker}.json`)), until);
    const by = days.map((x) => x.by);
    const near = tiesAtTheClose(by);
    return {
      ...s,
      days: days.length,
      start: days[0]?.iso ?? "",
      end: days.at(-1)?.iso ?? "",
      near,
      by,
    };
  });
  const years = [
    ...new Set(history.flatMap((h) => [h.start.slice(0, 4), h.end.slice(0, 4)])),
  ].sort();
  const range = (k: number, n: number) => interval(k, n).map(pct).join(" to ");
  const rate = (h: (typeof history)[number]) => h.near / h.days;
  const [all, found] = [
    history.reduce((a, h) => a + h.markets, 0),
    history.reduce((a, h) => a + h.ties, 0),
  ];
  const chances = history.flatMap((h) => Array.from({ length: h.markets }, () => rate(h)));
  const expected = chances.reduce((a, p) => a + p, 0);
  const parts = [
    "## How often a strike at the price ends in a tie, over five years",
    `The days from ${years[0]} to ${years.at(-1)}, all of them before the datasets' earliest day, ${until}. The stock's step, 0.50 or 0.10, is taken at the price of the datasets' last day.`,
    table(
      [
        "Stock",
        "Trading days",
        "Period",
        "Ties",
        "Rate",
        "95% interval",
        "Rate with the strike rounded to its step",
        "The volatility model",
      ],
      history.map((h) => [
        h.ticker,
        String(h.days),
        `${h.start} to ${h.end}`,
        String(h.near),
        `**${pct(rate(h))}**`,
        range(h.near, h.days),
        pct(shareWithStep(h.by, h.level, h.tick8)),
        pct(expectedTies(PROFILES.launch.strikeBps, volBpsOf(h.ticker), TIE_BAND_BPS)),
      ]),
    ),
    "The days of the datasets, without those that voided as a whole:",
    table(
      [
        "Stock",
        "Markets",
        "Ties",
        "Rate",
        "95% interval",
        "Expected by the five years",
        "Chance of so many or more",
      ],
      [
        ...history.map((h) => [
          h.ticker,
          String(h.markets),
          String(h.ties),
          pct(h.ties / h.markets),
          range(h.ties, h.markets),
          (rate(h) * h.markets).toFixed(1),
          pct(
            atLeast(
              h.ties,
              Array.from({ length: h.markets }, () => rate(h)),
            ),
          ),
        ]),
        [
          "**All**",
          String(all),
          String(found),
          pct(found / all),
          range(found, all),
          expected.toFixed(1),
          pct(atLeast(found, chances)),
        ],
      ],
    ),
  ];
  console.log(parts.join("\n\n"));
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
