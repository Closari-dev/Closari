// Is a dividend or split step of a listed stock ahead? A day that is listed before it will be void, and anybody can list
// one, so the guardian has to hear of it while there is time to skip the day.
import { calendar, steps } from "@closari/core";
import type { Address } from "viem";
import type { Finding } from "../context.ts";
import type { SessionToken } from "./next-listing.ts";

/** The alert starts this long before the open. */
export const STEP_NOTICE = 8 * 86_400;
/** From this long before the bell after which the day can be listed, it comes every hour. Before that it comes once. */
const URGENT = 86_400;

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
