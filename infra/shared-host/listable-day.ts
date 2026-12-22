// Prints the day that DeployLocal.s.sol would list if it ran now, or says why there is none and exits with 1.
// deploy.sh runs this before it resets the devnet, so a run at the wrong time leaves the chain as it is.
// Usage: listable-day.ts [unix seconds]
import {
  COVERED_FROM,
  COVERED_TO,
  isoOf,
  type Session,
  sessionFor,
} from "../../packages/core/src/calendar/nyse.ts";

/** DeployLocal._nextListableDay: a day can be listed until 70 minutes before its close, within 10 days. */
const LEAD_SECONDS = 4_200;
const DAYS = 10;
/** The reset and the deploy take a few minutes, so the day must still be listable after them. */
export const DEPLOY_SECONDS = 600;

function sessionOn(dayId: number): Session | null {
  const iso = isoOf(dayId);
  return iso < COVERED_FROM || iso > COVERED_TO ? null : sessionFor(iso);
}

/** The day that `_nextListableDay` finds at `now` (unix seconds): its close is far enough away, and the trading day
 *  before it has closed. */
export function listableDay(now: number): Session | null {
  const today = Math.floor(now / 86_400);
  for (let d = today; d < today + DAYS; d++) {
    const s = sessionOn(d);
    if (!s || now + LEAD_SECONDS >= s.closeTs) continue;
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
      `DeployLocal finds no day to list now: listing stops 70 minutes before a close and starts again at the close, and the deploy takes some minutes. Run this again ${when}.`,
    );
    process.exit(1);
  }
  console.log(day.iso);
}
