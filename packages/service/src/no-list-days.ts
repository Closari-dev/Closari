// Days for which a stock must not be listed, because it is known beforehand that they will be void. On Base the issuer raises a
// token's multiplier on the day on which the company pays its dividend, during the session and at once (NVDAc on 2026-10-01 and on
// 2026-12-23), and it paused the price before the bell of the day before a split. Whoever knows that a day will be void can trade
// in it at the cost of the others. Anybody can list a day, so the guardian has to skip it in time; the keeper leaves it out by
// itself.
//
// To enter a day: only from the company's own page. A date that is not announced is not "none": up to which day the companies'
// news were looked through stands in packages/core/src/calendar/steps.ts (`checkedUntil`), and the monitor warns before it ends.
import { calendar, chain, steps } from "@closari/core";
import type { Address } from "viem";

export type NoListReason = "dividend payment" | "eve of a split" | "split";
export type NoListDay = {
  ticker: string;
  /** The stock token itself, not Closari's view of it. */
  token: string;
  /** The session, YYYY-MM-DD in New York. */
  day: string;
  reason: NoListReason;
  source: string;
};

const nvda = chain.LAUNCH_STOCKS.find((s) => s.ticker === "NVDA")?.token as string;
const NVIDIA = "https://nvidianews.nvidia.com/news/nvidia-announces-financial-results-for";

export const NO_LIST_DAYS: readonly NoListDay[] = [
  {
    ticker: "NVDA",
    token: nvda,
    day: "2026-10-01",
    reason: "dividend payment",
    source: `${NVIDIA}-second-quarter-fiscal-2027`,
  },
  {
    ticker: "NVDA",
    token: nvda,
    day: "2026-12-23",
    reason: "dividend payment",
    source: `${NVIDIA}-third-quarter-fiscal-2027`,
  },
];

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Why this session of the stock must not be listed; null: nothing is known against it. */
export const noListDay = (
  stockToken: string,
  dayId: number,
  days: readonly NoListDay[] = NO_LIST_DAYS,
): NoListDay | null =>
  days.find((d) => same(d.token, stockToken) && calendar.dayIdOf(d.day) === dayId) ?? null;

/** Whether the companies' news were looked through for this session. False: what happens on it is open, not "nothing". */
export const isDayChecked = (stockToken: string, dayId: number, chainId: number): boolean => {
  const check = steps.stepCheckOf(stockToken, steps.stepChecksOf(chainId));
  return check !== undefined && dayId <= calendar.dayIdOf(check.checkedUntil);
};

/** The lists of core name the stock tokens; everything on the chain names the views. `views`: view → stock token. */
export function byView<T extends { token: string }>(
  list: readonly T[],
  views: ReadonlyMap<Address, Address>,
): T[] {
  return list.flatMap((x) => {
    const named = [...views].filter(([, token]) => same(token, x.token)).map(([view]) => view);
    return named.length ? named.map((view) => ({ ...x, token: view })) : [x];
  });
}
