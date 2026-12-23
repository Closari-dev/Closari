// The steps of a stock token's multiplier: a dividend or a split. A day that is listed before a step and settled after it
// is void, and its trading stops the moment the step can be seen on the token. A void pays the average prices of the last
// hour before the open, so whoever pushes a price just before the step keeps it. Such a day is listed after its step.
import { CA_AFTER } from "../settlement/rules.ts";
import { dayIdOf, isoOf, LISTING_ENDS_BEFORE_OPEN, sessionFor } from "./nyse.ts";

/** What a stock token says about its multiplier (IStockToken). `effectiveAt` is the time of the pending step while the
 *  two multipliers differ, and of the latest step once they are equal. */
export type StepState = { uiMultiplier: bigint; newUIMultiplier: bigint; effectiveAt: bigint };

export type ExDay = {
  ticker: string;
  /** The stock token on chain 4663 (contracts/config/assets.4663.json). */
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
 *  so the ex-day of a cash dividend is normally its record date. TSLA and PLTR have never paid one. */
export const EX_DAYS: readonly ExDay[] = [
  {
    ticker: "NVDA",
    token: "0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec",
    day: "2026-12-02",
    kind: "dividend",
    source:
      "https://nvidianews.nvidia.com/news/nvidia-announces-financial-results-for-third-quarter-fiscal-2027",
  },
];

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
    .filter((e) => e.token.toLowerCase() === d.token.toLowerCase())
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
