// The days on which no market of a stock is to be listed on Base: the day on which its dividend is paid, the day of a split and
// the session before a split. On such a day the token's multiplier changes or its price is paused, so that the day voids, and
// whoever knows it can trade on that. This is not the list of ex-days (steps.ts): Coinbase's tokens take a dividend in on
// its payment day. The keeper does not list a day of this list, and the guardian blocks it on the factory (`setSkip`).
//
// Only what the company itself has announced stands here, each with its source. To keep the list: read the company's news when it
// publishes its results, enter the day with its source and the date of the look-up, and set `since` of the open question to the
// day after it. For a split enter two days: the session before it and the first session at the new price.
import { BASE, LAUNCH_STOCKS, type LaunchStock, stockOf } from "../chain.ts";
import { dayIdOf } from "./nyse.ts";

export type LeftOutReason = "dividend payment" | "eve of a split" | "split";
export type LeftOutDay = {
  ticker: string;
  /** The trading day, YYYY-MM-DD in New York. */
  day: string;
  reason: LeftOutReason;
  /** The company's own announcement. */
  source: string;
  /** The day on which somebody read the source. */
  lookedUp: string;
};
/** Something that will come and has no date yet. */
export type OpenQuestion = {
  ticker: string;
  reason: "dividend payment" | "split";
  /** From this day on the list does not know. */
  since: string;
  /** What is known, and where to look. */
  note: string;
  source: string;
  lookedUp: string;
};

const NVDA_Q2 =
  "https://nvidianews.nvidia.com/news/nvidia-announces-financial-results-for-second-quarter-fiscal-2027";
const NVDA_Q3 =
  "https://nvidianews.nvidia.com/news/nvidia-announces-financial-results-for-third-quarter-fiscal-2027";

/** Only stocks of LAUNCH_STOCKS stand here: whoever adds one there looks its company up first. TSLA, AMZN, INTC and MSTR have
 *  no entry, because none of them was found to pay a dividend (COMPANY_CHECKS in steps.ts). On the days since October the tokens'
 *  multipliers were read on the chain, and they rose on just these days: NVDA on 2026-10-01 at 12:47 ET and on 2026-12-23 at
 *  14:10, GOOGL on 2026-12-14 at 9:30:11. */
const DAYS: readonly LeftOutDay[] = [
  {
    ticker: "NVDA",
    day: "2026-10-01",
    reason: "dividend payment",
    source: NVDA_Q2,
    lookedUp: "2026-12-25",
  },
  {
    ticker: "NVDA",
    day: "2026-12-23",
    reason: "dividend payment",
    source: NVDA_Q3,
    lookedUp: "2026-12-25",
  },
  {
    ticker: "GOOGL",
    day: "2026-09-14",
    reason: "dividend payment",
    source:
      "https://www.sec.gov/Archives/edgar/data/1652044/000165204426000066/googexhibit991q22026.htm",
    lookedUp: "2026-12-26",
  },
  {
    ticker: "GOOGL",
    day: "2026-12-14",
    reason: "dividend payment",
    source:
      "https://www.sec.gov/Archives/edgar/data/1652044/000165204426000080/googexhibit991q32026.htm",
    lookedUp: "2026-12-26",
  },
];
const OPEN: readonly OpenQuestion[] = [
  {
    ticker: "NVDA",
    reason: "dividend payment",
    since: "2026-12-24",
    note: "NVIDIA pays a dividend every quarter and names the next payment day with its results. The day after 2026-12-23 is not announced yet: look at the results of the fourth quarter of fiscal 2027.",
    source: NVDA_Q3,
    lookedUp: "2026-12-25",
  },
  {
    ticker: "GOOGL",
    reason: "dividend payment",
    since: "2026-12-15",
    note: "Alphabet pays a dividend every quarter and names the next payment day with its results. The day after 2026-12-14 is not announced yet: look at the results of the fourth quarter of 2026.",
    source:
      "https://www.sec.gov/Archives/edgar/data/1652044/000165204426000080/googexhibit991q32026.htm",
    lookedUp: "2026-12-26",
  },
];
const LEFT_OUT_BY_CHAIN: Readonly<Record<number, readonly LeftOutDay[]>> = {
  [BASE.id]: DAYS,
};
const OPEN_BY_CHAIN: Readonly<Record<number, readonly OpenQuestion[]>> = {
  [BASE.id]: OPEN,
};

export const leftOutDaysOf = (chainId: number): readonly LeftOutDay[] =>
  LEFT_OUT_BY_CHAIN[chainId] ?? [];
export const openQuestionsOf = (chainId: number): readonly OpenQuestion[] =>
  OPEN_BY_CHAIN[chainId] ?? [];

/** Other lists than Base's own, for tests and for another chain. */
export type LeftOutLists = {
  days?: readonly LeftOutDay[];
  open?: readonly OpenQuestion[];
  stocks?: readonly LaunchStock[];
};

/** `stock`: a ticker, Coinbase's token or Closari's reader contract. */
const tickerOf = (stock: string, stocks: readonly LaunchStock[] = LAUNCH_STOCKS): string =>
  stockOf(stock, stocks)?.ticker ?? stock;

/** Why this stock is not to be listed for this day; null when nothing on the list speaks against it. That is no promise that
 *  nothing will: `openQuestions` says what the list does not know. */
export function leftOut(stock: string, dayId: number, o: LeftOutLists = {}): LeftOutDay | null {
  const ticker = tickerOf(stock, o.stocks);
  return (
    (o.days ?? leftOutDaysOf(BASE.id)).find(
      (d) => d.ticker === ticker && dayIdOf(d.day) === dayId,
    ) ?? null
  );
}

/** The first day of the list for this stock on `from` or after it. */
export function nextLeftOut(stock: string, from: number, o: LeftOutLists = {}): LeftOutDay | null {
  const ticker = tickerOf(stock, o.stocks);
  return (
    (o.days ?? leftOutDaysOf(BASE.id))
      .filter((d) => d.ticker === ticker && dayIdOf(d.day) >= from)
      .sort((a, b) => a.day.localeCompare(b.day))[0] ?? null
  );
}

/** What has to be looked up, as seen on the day `from`: questions that began by then and that no day of the list answers. */
export function openQuestions(from: number, o: LeftOutLists = {}): OpenQuestion[] {
  const days = o.days ?? leftOutDaysOf(BASE.id);
  return (o.open ?? openQuestionsOf(BASE.id)).filter(
    (q) =>
      dayIdOf(q.since) <= from &&
      !days.some((d) => d.ticker === q.ticker && d.reason === q.reason && d.day >= q.since),
  );
}
