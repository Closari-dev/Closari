// Is a dividend or split step of a listed stock ahead? A day that is listed before it will be void, and anybody can list
// one, so the guardian has to hear of it while there is time to skip the day.
import { calendar, leftOut, steps } from "@closari/core";
import { LIVE_CHAIN_ID } from "@closari/service";
import type { Address } from "viem";
import type { Finding } from "../context.ts";
import type { SessionToken } from "./next-listing.ts";

/** The alert starts this long before the open. */
export const STEP_NOTICE = 8 * 86_400;
/** From this long before the bell after which the day can be listed, it comes every hour. Before that it comes once. */
const URGENT = 86_400;

/** The warn comes so many days before a date runs out. */
const LIST_NOTICE_DAYS = 14;

/** Whether somebody still keeps the list of ex-days for each listed stock: once a day from 14 days before its date runs out
 *  on. The keeper lists all the same. Other chains have tokens of their own, which no list knows. */
export function listAgeFindings(
  listed: readonly { token: Address; ticker: string }[],
  now: number,
  chainId: number,
  checks: readonly steps.StepCheck[] = steps.STEP_CHECKS,
): Finding[] {
  const out: Finding[] = [];
  const today = Math.floor(now / 86_400);
  for (const { token, ticker } of listed) {
    const check = steps.stepCheckOf(token, checks);
    if (!check) {
      if (chainId === LIVE_CHAIN_ID)
        out.push({
          code: "stepListEnded",
          key: `stepListEnded:${token}:${today}`,
          msg: `${ticker} is listed and nobody has entered how far its ex-days were checked: a dividend or split step would come without an alert`,
          detail: { token, ticker },
          once: true,
        });
      continue;
    }
    const left = steps.checkedDaysLeft(check, now);
    if (left > LIST_NOTICE_DAYS) continue;
    const detail = { token, ticker, checkedUntil: check.checkedUntil, source: check.source };
    if (left >= 0)
      out.push({
        code: "stepListEnds",
        key: `stepListEnds:${token}:${today}`,
        msg: `the ex-days of ${ticker} are checked only until ${check.checkedUntil}`,
        detail,
        once: true,
      });
    else
      out.push({
        code: "stepListEnded",
        key: `stepListEnded:${token}:${today}`,
        msg: `the ex-days of ${ticker} were checked until ${check.checkedUntil}, and that has passed: a dividend or split step would come without an alert`,
        detail,
        once: true,
      });
  }
  return out;
}

/** A day that is left out has to be skipped by the guardian too, because anybody can list it from the bell before on. Said once a
 *  day from eight days before, and every hour in the last day before that bell, until the factory's own event shows the skip. */
export function skipFindings(
  rows: SessionToken[],
  views: ReadonlyMap<Address, Address>,
  now: number,
  lists: leftOut.LeftOutLists,
): Finding[] {
  return rows.flatMap((r) => {
    const why = leftOut.leftOut(views.get(r.token) ?? r.token, r.dayId, lists);
    if (!why || r.skipped || now >= r.openTs) return [];
    const urgent = r.listed || now >= r.prevCloseTs - URGENT;
    const key = `daySkipNeeded:${r.token}:${r.dayId}`;
    return [
      {
        code: "daySkipNeeded",
        key: urgent ? key : `${key}:${Math.floor(now / 86_400)}`,
        msg: r.listed
          ? `${r.ticker}'s day ${why.day} is listed although it is on the list of days that are left out (${why.reason})`
          : `${r.ticker}'s day ${why.day} is left out (${why.reason}) and not skipped on the factory: anybody can list it from the bell of the trading day before on`,
        detail: {
          token: r.token,
          ticker: r.ticker,
          dayId: r.dayId,
          day: why.day,
          reason: why.reason,
          source: why.source,
          skipBefore: new Date(r.prevCloseTs * 1_000).toISOString(),
        },
        once: !urgent,
      },
    ];
  });
}

/** What the list of left-out days does not know yet, for the listed stocks: a message a week until somebody has looked it up. */
export function openQuestionFindings(
  listed: readonly { token: Address; ticker: string }[],
  now: number,
  lists: leftOut.LeftOutLists,
): Finding[] {
  const today = Math.floor(now / 86_400);
  return leftOut
    .openQuestions(today, lists)
    .filter((q) => listed.some((l) => l.ticker === q.ticker))
    .map((q) => ({
      code: "leftOutOpen",
      key: `leftOutOpen:${q.ticker}:${q.reason}:${Math.floor(today / 7)}`,
      msg: `weekly reminder: the next ${q.reason} of ${q.ticker} has no date in the list of days that are left out. ${q.note} Its last results: ${q.source}`,
      detail: { ticker: q.ticker, reason: q.reason, since: q.since, source: q.source },
      once: true,
    }));
}

/** The states read from the tokens; null: this one did not answer. */
export type StepStates = ReadonlyMap<Address, steps.StepState | null>;

/** For each stock the earliest session that its step voids, until the day is skipped; and, once the step has been applied,
 *  the skipped day that can be opened again. `unmeasured`: the alerts of which this run cannot say whether they are over. */
export function stepFindings(
  rows: SessionToken[],
  states: StepStates,
  now: number,
  exDays: readonly steps.ExDay[] = steps.EX_DAYS,
): { findings: Finding[]; unmeasured: string[] } {
  const findings: Finding[] = [];
  const unmeasured: string[] = [];
  const done = new Set<Address>();
  for (const r of [...rows].sort((a, b) => a.dayId - b.dayId)) {
    if (done.has(r.token) || now < r.openTs - STEP_NOTICE) continue;
    const key = `multiplierPending:${r.token}:${r.dayId}`;
    const state = states.get(r.token) ?? null;
    const ahead = steps.stepAhead(r, state, exDays);
    if (ahead) done.add(r.token);
    // After the bell before an ex-day only the token knows whether the step has come.
    if (!state && (!ahead || now > r.prevCloseTs)) {
      unmeasured.push(key, `${key}:applied`);
      continue;
    }
    const listable = now < r.openTs - calendar.LISTING_ENDS_BEFORE_OPEN;
    if (!ahead) {
      const at = Number(state?.effectiveAt ?? 0);
      if (r.skipped && !r.listed && listable && at > r.prevCloseTs && at <= now)
        findings.push({
          code: "multiplierPending",
          key: `${key}:applied`,
          msg: `the step of ${r.ticker} has been applied and its day is still skipped: the guardian can open it again with --unskip until an hour before the open`,
          detail: { token: r.token, ticker: r.ticker, dayId: r.dayId, effectiveAt: at },
          once: true,
        });
      continue;
    }
    const day = calendar.isoOf(r.dayId);
    if (r.listed ? now >= r.openTs : r.skipped || !listable) continue;
    findings.push({
      code: "multiplierPending",
      key,
      msg: r.listed
        ? `a dividend or split step of ${r.ticker} is ahead and its day ${day} is listed already: at the step its trading stops, and the day will be void`
        : `a dividend or split step of ${r.ticker} is ahead, and its day ${day} is not skipped: anybody can list it from the bell of the trading day before on`,
      detail: {
        token: r.token,
        ticker: r.ticker,
        dayId: r.dayId,
        day,
        skipBefore: new Date(r.prevCloseTs * 1_000).toISOString(),
        ...(ahead.by === "token"
          ? { by: "token", effectiveAt: ahead.effectiveAt }
          : { by: "list", exDay: ahead.exDay.day, kind: ahead.exDay.kind }),
      },
      once: !r.listed && now < r.prevCloseTs - URGENT,
    });
  }
  return { findings, unmeasured };
}
