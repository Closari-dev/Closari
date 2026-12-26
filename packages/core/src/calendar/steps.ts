// The steps of a stock token's multiplier: a dividend or a split. A day that is listed before a step and settled after it
// is void, and its trading stops the moment the step can be seen on the token. Whoever foresees that can trade just before
// it at the cost of the others. Such a day is listed after its step.
import { BASE, LAUNCH_STOCKS, sameStock } from "../chain.ts";
import { CA_AFTER } from "../settlement/rules.ts";
import { dayIdOf, isoOf, LISTING_ENDS_BEFORE_OPEN, sessionFor } from "./nyse.ts";

/** What a stock token says about its multiplier (IStockToken). `effectiveAt` is the time of the pending step while the
 *  two multipliers differ, and of the latest step once they are equal. On Base it is not always so: a step made with
 *  the token's immediate function leaves `effectiveAt` at 0, and NVDAc's latest one was such a step. */
export type StepState = { uiMultiplier: bigint; newUIMultiplier: bigint; effectiveAt: bigint };

export type ExDay = {
  ticker: string;
  /** The stock token, on the chain under which the entry stands. */
  token: `0x${string}`;
  /** The earliest session without the dividend, or with the split, as YYYY-MM-DD in New York. */
  day: string;
  kind: "dividend" | "split";
  /** Where the company says so. */
  source: string;
};

/** The ex-days that are known. The token gives no notice of a dividend step: at the listing of NVDA's day 2026-12-02 its
 *  two multipliers were equal, and the new one came at 20:15:54 ET, four hours later
 *  (replay/datasets/sample/tokens/NVDA.jsonl). So each day has to be entered here as soon as the company announces it,
 *  and the keeper and the monitor deployed with it before the bell of the session before. US stocks settle in one day,
 *  so the ex-day of a cash dividend is normally its record date. */
const EX_DAYS_BY_CHAIN: Readonly<Record<number, readonly ExDay[]>> = {
  4663: [
    {
      ticker: "NVDA",
      token: "0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec",
      day: "2026-12-02",
      kind: "dividend",
      source:
        "https://nvidianews.nvidia.com/news/nvidia-announces-financial-results-for-third-quarter-fiscal-2027",
    },
  ],
  // A token of Base takes a dividend in on the day it is PAID, not on the ex-day: NVDAc's multiplier rose on 2026-10-01 at
  // 12:47 ET and on 2026-12-23 at 14:10 ET, NVIDIA's two payment days, each time at once and with no time set on the token
  // (`effectiveAt` 0). `stepAhead` works with ex-days and with `effectiveAt`, so payment days do not belong here: they
  // stand in left-out.ts.
  [BASE.id]: [],
};
/** All of them: a token's address says which chain it is on. */
export const EX_DAYS: readonly ExDay[] = Object.values(EX_DAYS_BY_CHAIN).flat();
/** Those of one chain. A chain without a list of its own (a test network, a local node) gets all. */
export const exDaysOf = (chainId: number): readonly ExDay[] => EX_DAYS_BY_CHAIN[chainId] ?? EX_DAYS;

export type StepCheck = {
  ticker: string;
  token: `0x${string}`;
  /** Up to and with this day (YYYY-MM-DD) every ex-day of the stock is in EX_DAYS, as far as the source goes. */
  checkedUntil: string;
  source: string;
  /** What the date does not cover. */
  open?: string;
};

/** How far EX_DAYS was checked, for every listed stock. A list that nobody keeps looks like one without a step ahead, so the
 *  monitor warns before a date runs out (`stepListEnds`, `stepListEnded`). To renew one: look at the company's investor
 *  page, enter the ex-days that it names, then the new date with its source. A date ends where the next news is expected:
 *  NVDA names its next dividend with the results at the end of February. TSLA and PLTR say in their annual reports that
 *  they never paid one, and the next reports are due at the end of January and in the middle of February. */
const CHECKS_4663: readonly StepCheck[] = [
  {
    ticker: "NVDA",
    token: "0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec",
    checkedUntil: "2027-02-26",
    source:
      "https://nvidianews.nvidia.com/news/nvidia-announces-financial-results-for-third-quarter-fiscal-2027",
  },
  {
    ticker: "TSLA",
    token: "0x322f0929c4625ed5bad873c95208d54e1c003b2d",
    checkedUntil: "2027-01-29",
    source: "https://www.sec.gov/Archives/edgar/data/1318605/000162828026003952/tsla-20251231.htm",
  },
  {
    ticker: "PLTR",
    token: "0x894e1ec2d74ffe5aef8dc8a9e84686accb964f2a",
    checkedUntil: "2027-02-16",
    source:
      "https://www.sec.gov/Archives/edgar/data/0001321655/000132165526000011/pltr-20251231.htm",
  },
];

type CompanyCheck = Pick<StepCheck, "ticker" | "checkedUntil" | "source">;
/** How far the companies' own news was read, by ticker and not by token. A launch stock without an entry here has none in
 *  STEP_CHECKS, and the launch check refuses it. A date ends before the week in which the company publishes its next results, by
 *  the dates of the year before. Read on 2026-12-26:
 *  - GOOGL and NVDA pay a dividend each quarter; the days are in left-out.ts.
 *  - INTC paid none in 2025 (annual report). MSTR never paid one on its common stock (quarterly report of June 2026).
 *  - AMZN: the parts of its annual report that could be read name no dividend; that it never paid one was read elsewhere only.
 *  - No announced split was found for any of the six. */
const COMPANY_CHECKS: readonly CompanyCheck[] = [
  {
    ticker: "AMZN",
    checkedUntil: "2027-01-26",
    source: "https://www.sec.gov/Archives/edgar/data/1018724/000101872426000004/amzn-20251231.htm",
  },
  {
    ticker: "GOOGL",
    checkedUntil: "2027-01-26",
    source:
      "https://www.sec.gov/Archives/edgar/data/1652044/000165204426000080/googexhibit991q32026.htm",
  },
  {
    ticker: "INTC",
    checkedUntil: "2027-01-20",
    source:
      "https://www.intc.com/filings-reports/all-sec-filings/content/0000050863-26-000011/intc-20251227.htm",
  },
  {
    ticker: "MSTR",
    checkedUntil: "2027-01-26",
    source: "https://www.sec.gov/Archives/edgar/data/1050446/000105044626000044/mstr-20260630.htm",
  },
  ...CHECKS_4663,
];

/** What the companies say about their dividends and splits is the same for every token of the stock. It does not cover the
 *  day on which a dividend is paid, nor a change for another reason. */
const OPEN_ON_BASE =
  "The token takes a dividend in on its payment day, not on the ex-day, and sets no time for it before; left-out.ts has those days. The issuer also names fees and taxes as reasons for a change.";
const CHECKS_BASE: readonly StepCheck[] = LAUNCH_STOCKS.flatMap(({ ticker, token }) => {
  const company = COMPANY_CHECKS.find((c) => c.ticker === ticker);
  return company ? [{ ...company, token, open: OPEN_ON_BASE }] : [];
});

const CHECKS_BY_CHAIN: Readonly<Record<number, readonly StepCheck[]>> = {
  4663: CHECKS_4663,
  [BASE.id]: CHECKS_BASE,
};
/** All of them: a token's address says which chain it is on. */
export const STEP_CHECKS: readonly StepCheck[] = Object.values(CHECKS_BY_CHAIN).flat();
/** Those of one chain. A chain without a list of its own (a test network, a local node) gets all. */
export const stepChecksOf = (chainId: number): readonly StepCheck[] =>
  CHECKS_BY_CHAIN[chainId] ?? STEP_CHECKS;

export const stepCheckOf = (
  token: string,
  checks: readonly StepCheck[] = STEP_CHECKS,
): StepCheck | undefined => checks.find((c) => sameStock(c.token, token));

/** The days left until a date runs out, counted in UTC: 0 on its last day, below 0 once it has passed. */
export const checkedDaysLeft = (c: StepCheck, now: number): number =>
  dayIdOf(c.checkedUntil) - Math.floor(now / 86_400);

/** A step that comes late keeps the sessions of so many calendar days after the ex-day back too: a long weekend. */
const LATE_STEP_DAYS = 4;

export type StepDay = { token: string; dayId: number; openTs: number; closeTs: number };
/** A step that is still to come: the token says so, or the list does. */
export type StepAhead = { by: "token"; effectiveAt: number } | { by: "list"; exDay: ExDay };

/** The bell of the session before `dayId`. */
export function bellBefore(dayId: number): number {
  for (let d = dayId - 1; ; d--) {
    const s = sessionFor(isoOf(d));
    if (s) return s.closeTs;
  }
}

/** The step that has to be applied before `d` may be listed; null when there is none. `state` null: the token could not
 *  be read, and then a known ex-day counts as still to come. */
export function stepAhead(
  d: StepDay,
  state: StepState | null,
  exDays: readonly ExDay[] = EX_DAYS,
): StepAhead | null {
  const pending = state !== null && state.newUIMultiplier !== state.uiMultiplier;
  // The factory refuses the day by the same rule.
  if (pending && state.effectiveAt <= BigInt(d.closeTs + CA_AFTER))
    return { by: "token", effectiveAt: Number(state.effectiveAt) };
  const exDay = exDays
    .filter((e) => sameStock(e.token, d.token))
    .filter((e) => dayIdOf(e.day) <= d.dayId && d.dayId - dayIdOf(e.day) <= LATE_STEP_DAYS)
    .sort((a, b) => b.day.localeCompare(a.day))[0];
  if (!exDay) return null;
  const applied =
    state !== null && !pending && state.effectiveAt > BigInt(bellBefore(dayIdOf(exDay.day)));
  return applied ? null : { by: "list", exDay };
}

/** Whether a day without a listing is without it because of a step: one still to come, or one that came when the day
 *  could no longer be listed. */
export function heldForStep(
  d: StepDay,
  state: StepState | null,
  exDays: readonly ExDay[] = EX_DAYS,
): boolean {
  if (stepAhead(d, state, exDays)) return true;
  if (!state) return false;
  const at = Number(state.effectiveAt);
  return at > d.openTs - LISTING_ENDS_BEFORE_OPEN && at <= d.closeTs + CA_AFTER;
}
