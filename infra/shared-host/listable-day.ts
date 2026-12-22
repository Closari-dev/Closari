// Prints the day that DeployLocal.s.sol would list if it ran now, or says why there is none and exits with 1.
// deploy.sh runs this before it resets the devnet, so a run at the wrong time leaves the chain as it is.
// Usage: listable-day.ts [unix seconds]
import {
  COVERED_FROM,
  COVERED_TO,
  isoOf,
  LISTING_ENDS_BEFORE_OPEN,
  type Session,
  sessionFor,
} from "../../packages/core/src/calendar/nyse.ts";

/** DeployLocal._nextListableDay looks this many days ahead. */
const DAYS = 10;
/** The reset and the deploy take a few minutes, so the day must still be listable after them. */
export const DEPLOY_SECONDS = 600;

function sessionOn(dayId: number): Session | null {
  const iso = isoOf(dayId);
  return iso < COVERED_FROM || iso > COVERED_TO ? null : sessionFor(iso);
}

/** The day that `_nextListableDay` finds at `now` (unix seconds): its session opens in more than an hour, and the
 *  trading day before it has closed. */
export function listableDay(now: number): Session | null {
  const today = Math.floor(now / 86_400);
  for (let d = today; d < today + DAYS; d++) {
    const s = sessionOn(d);
    if (!s || now + LISTING_ENDS_BEFORE_OPEN >= s.openTs) continue;
    let prev: Session | null = null;
    for (let p = d - 1; p >= d - DAYS && !prev; p--) prev = sessionOn(p);
    if (!prev || prev.closeTs <= now) return s;
  }
  return null;
}

/** The day for a reset that starts at `now`: null when none is listable now, or none by the end of the deploy. */
export function dayForReset(now: number): Session | null {
  return listableDay(now) && listableDay(now + DEPLOY_SECONDS);
}

if (import.meta.main) {
  const now = Number(process.argv[2] ?? Math.floor(Date.now() / 1000));
  const day = dayForReset(now);
  if (!day) {
    const close = sessionOn(Math.floor(now / 86_400))?.closeTs;
    const when = close ? `after today's close (${new Date(close * 1000).toISOString()})` : "later";
    console.error(
      `DeployLocal finds no day to list now: a day can be listed only until an hour before its session opens, the next one from the close on, and the deploy takes some minutes. Run this again ${when}.`,
    );
    process.exit(1);
  }
  console.log(day.iso);
}
