// The days a replay dataset covers (M8 spec §6.2). Only full trading days are listed, so an early close never counts
// towards a window; it stays in the session list, because the day after it cannot take a stored close as its reference.
import { calendar, settlement } from "@closari/core";

const { dayIdOf, isoOf, sessionFor, sessionsBetween } = calendar;

export type Window = {
  /** The newest listed day. It names the dataset's folder. */
  end: string;
  /** The listed days, oldest to newest. */
  days: calendar.Session[];
};
export type DatasetSession = calendar.Session & { listed: boolean };

/** A dataset starts this many sessions before its window. Counted in sessions, not in calendar days: the opening day is
 *  listed right after the session before it, up to four calendar days earlier over a long weekend, and the round that
 *  listing takes as its reference can be a day older still. */
export const LEAD_SESSIONS = 3;

/** The `days` newest full trading days on or before `iso`. Throws when that would leave the calendar tables. */
export function windowEnding(iso: string, days: number): Window {
  if (!Number.isInteger(days) || days < 1) throw new RangeError(`bad number of days ${days}`);
  const out: calendar.Session[] = [];
  for (let d = dayIdOf(iso); out.length < days; d--) {
    const s = sessionFor(isoOf(d));
    if (s && !s.early) out.unshift(s);
  }
  return { end: (out.at(-1) as calendar.Session).iso, days: out };
}

/** 7 days before the launch date, or the newest full trading day before that when it is not one itself. */
export const launchWindowEnd = (launchIso: string): string =>
  windowEnding(isoOf(dayIdOf(launchIso) - 7), 1).end;

/** The newest full trading day that is closed for good at `now` (unix seconds): its settle window has passed, so no
 *  result of that day can still change. */
export function rehearsalEnd(now: number): string {
  for (let d = Math.floor(now / 86_400); ; d--) {
    const s = sessionFor(isoOf(d));
    if (s && !s.early && now > s.closeTs + settlement.SETTLE_WINDOW) return s.iso;
  }
}

/** Every session of a dataset: LEAD_SESSIONS before the window, then all up to its end, early closes included. */
export function sessionsForWindow(w: Window): DatasetSession[] {
  const opening = w.days[0] as calendar.Session;
  const lead: calendar.Session[] = [];
  for (let d = opening.dayId - 1; lead.length < LEAD_SESSIONS; d--) {
    const s = sessionFor(isoOf(d));
    if (s) lead.unshift(s);
  }
  const listed = new Set(w.days.map((s) => s.iso));
  return [...lead, ...sessionsBetween(opening.iso, w.end)].map((s) => ({
    ...s,
    listed: listed.has(s.iso),
  }));
}
