// A market's day (M9): listed after a close, traded until the US session opens at 9:30 ET, settled after the next close.
// Free of viem and the API client, so that the paper desk and the chapters use the same words.
import type { MarketState } from "./api/types.ts";
import { etDateTime, etTime, etWeekday, etWithLocal, localClock, spanText } from "./format.ts";

/** SettlementOracle.SETTLE_DELAY (core settlement/rules.ts): the wait after the close before a day can settle. */
export const RESULT_DELAY = 300;
/** The earliest moment of a day's result: 16:05 ET, or 13:05 ET on an early-close day. */
export const resultTs = (m: { closeTs: number }): number => m.closeTs + RESULT_DELAY;

/** Trading has ended and the result is not there yet: from the session's open until the day settles. */
export function tradingEnded(
  m: { state: MarketState; haltTs: number },
  blockTs: number | null,
): boolean {
  return m.state === "TRADING" && blockTs !== null && blockTs >= m.haltTs;
}

/** What follows once trading has ended. */
export function resultText(m: { closeTs: number }, blockTs: number, zone?: string): string {
  const at = resultTs(m);
  return blockTs > at
    ? "The result is due now."
    : `The result comes after the close, about ${etWithLocal(at, zone)}.`;
}

/** The desk's clock in one line: when trading ends and in how long, or when the result comes; null after the result. */
export function clockLine(
  m: { state: MarketState; haltTs: number; closeTs: number },
  blockTs: number | null,
  zone?: string,
): string | null {
  if (m.state !== "TRADING") return null;
  if (blockTs === null) return `Trading ends at ${etWithLocal(m.haltTs, zone)}.`;
  if (tradingEnded(m, blockTs)) return `Trading has ended. ${resultText(m, blockTs, zone)}`;
  const dateOf = (ts: number) => etDateTime(ts).slice(0, 10);
  const day = dateOf(m.haltTs) === dateOf(blockTs) ? "" : `on ${etWeekday(m.haltTs)} `;
  return `Trading ends ${day}at ${etWithLocal(m.haltTs, zone)}, in ${spanText(m.haltTs - blockTs)}.`;
}

export type ClockPoint = { label: string; time: string; local: string | null };
/** The three moments of a market's life, in ET with the reader's clock beside them. */
export function clockPoints(
  m: { createdTs: number; haltTs: number; closeTs: number },
  zone?: string,
): ClockPoint[] {
  const point = (label: string, ts: number): ClockPoint => ({
    label,
    time: `${etWeekday(ts)} ${etTime(ts).replace(" ET", "")}`,
    local: localClock(ts, zone),
  });
  return [
    point("Listed", m.createdTs),
    point("Trading ends", m.haltTs),
    point("Result", resultTs(m)),
  ];
}

/** The clock line's fill (0..1): the first half from the listing to the end of trading, the second to the result. */
export function dayProgress(
  blockTs: number | null,
  m: { createdTs: number; haltTs: number; closeTs: number },
): number {
  if (blockTs === null) return 0;
  const half = (from: number, to: number) =>
    to <= from ? Number(blockTs >= to) : Math.min(1, Math.max(0, (blockTs - from) / (to - from)));
  return (half(m.createdTs, m.haltTs) + half(m.haltTs, resultTs(m))) / 2;
}
