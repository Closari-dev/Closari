// A smaller dataset out of a larger one: some of its stocks over its newest days. The fork replay runs on one, because every
// block and stock costs archive calls.
import { settlement } from "@closari/core";
import type { Dataset, WalkedPhase } from "./types.ts";
import { type DatasetSession, sessionsForWindow, windowEnding } from "./window.ts";

const { aggRoundOf, phaseOf } = settlement;

export function cut(d: Dataset, tickers: readonly string[], days: number): Dataset {
  const window = windowEnding(d.manifest.window.end, days);
  const sessions = sessionsForWindow(window);
  const from = (sessions[0] as DatasetSession).openTs;
  const listed = new Set(window.days.map((s) => s.iso));
  const blocks = d.blocks.filter((b) => listed.has(b.iso));
  const to = blocks.at(-1)?.settlement.ts ?? 0;
  const mine = <T extends { ticker: string; iso: string }>(rows: T[] | undefined) =>
    rows?.filter((x) => tickers.includes(x.ticker) && listed.has(x.iso));

  const rounds: Dataset["rounds"] = {};
  const walked: Record<string, WalkedPhase[]> = {};
  for (const ticker of tickers) {
    const all = d.rounds[ticker] ?? [];
    const own: settlement.Round[] = [];
    walked[ticker] = [];
    const last = Number(phaseOf(all.at(-1)?.roundId ?? 0n));
    for (let phase = 1; phase <= last; phase++) {
      const whole = all.filter((r) => phaseOf(r.roundId) === BigInt(phase));
      const [opening] = whole;
      if (!opening || opening.updatedAt > to) break; // a phase that opened after these days
      const inside = whole.filter((r) => r.updatedAt >= from && r.updatedAt <= to);
      const was = d.manifest.walked?.[ticker]?.find((w) => w.phase === phase);
      const n = (r: settlement.Round) => Number(aggRoundOf(r.roundId));
      const [first, end] = [inside[0], inside.at(-1)];
      const before = whole.filter((r) => r.updatedAt < from).at(-1);
      const after = whole.find((r) => r.updatedAt > to);
      // The larger dataset has the neighbours, except at its own edges, where it says when they were written.
      const atItsStart = first !== undefined && n(first) === was?.rounds?.[0];
      walked[ticker].push({
        phase,
        rounds: first && end ? [n(first), n(end)] : null,
        before: atItsStart ? was.before : (before?.updatedAt ?? null),
        after: after?.updatedAt ?? was?.after ?? null,
      });
      if (first !== opening) own.push(opening);
      own.push(...inside);
    }
    rounds[ticker] = own;
  }

  const { missed, cases, walked: _, ...manifest } = d.manifest;
  return {
    manifest: {
      ...manifest,
      window: { end: window.end, days, roundsFrom: from },
      tickers: d.manifest.tickers.filter((t) => tickers.includes(t.ticker)),
      ...(d.manifest.walked ? { walked } : {}),
      ...(missed ? { missed: mine(missed) } : {}),
      ...(cases ? { cases: mine(cases) } : {}),
    },
    sessions,
    blocks,
    rounds,
    tokens: Object.fromEntries(
      tickers.map((t) => [t, (d.tokens[t] ?? []).filter((x) => listed.has(x.iso))]),
    ),
  };
}
