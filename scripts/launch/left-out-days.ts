// The days on which a stock must not be listed, for a person: packages/core/src/calendar/left-out.ts has them and says why. A day
// that nobody left out voids, and whoever knew it can trade on that.
import { calendar, leftOut } from "@closari/core";

/** Every known day of a stock from the day `from` on. */
export function leftOutAhead(ticker: string, from: number): leftOut.LeftOutDay[] {
  const found: leftOut.LeftOutDay[] = [];
  for (let at = from; ; ) {
    const next = leftOut.nextLeftOut(ticker, at);
    if (!next) return found;
    found.push(next);
    at = calendar.dayIdOf(next.day) + 1;
  }
}

/** One line for each stock: its next day with the source, or what is not known. Never just "none". */
export function leftOutLines(tickers: readonly string[], from: number): string[] {
  const open = leftOut.openQuestions(from);
  return tickers.flatMap((ticker) => {
    const [next] = leftOutAhead(ticker, from);
    const questions = open.filter((q) => q.ticker === ticker);
    return [
      ...(next
        ? [`leave out       ${ticker} ${next.day}: ${next.reason} (${next.source})`]
        : questions.length === 0
          ? [
              `leave out       ${ticker}: no day ahead was announced, as far as core's calendar goes`,
            ]
          : []),
      ...questions.map(
        (q) =>
          `OPEN            ${ticker}, ${q.reason}: ${q.note} (${q.source}, read on ${q.lookedUp})`,
      ),
    ];
  });
}
