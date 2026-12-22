import { calendar } from "@closari/core";
import type { AlertCode, AlertSink } from "@closari/service";
import type { Address } from "viem";
import type { ExecResult } from "./executor.ts";
import { type Action, actionKey } from "./planner.ts";
import type { Snapshot } from "./snapshot.ts";

/** Retries in a row that alert. The waits between them add up to 5.5 minutes for settleClose and 7.5 for the rest. */
export const STUCK_AFTER = 5;

type Alert = { code: AlertCode; suffix: string };
type Run = {
  failures: number;
  about: Record<string, unknown>;
  /** What was raised for it. */
  raised: Alert | null;
};

/** The pool has no room for the day's markets, and nothing makes any: no market of an earlier day waits for its sweep. That
 *  markets of the same evening are traded already does not matter, they stay until the day is over. */
const poolTooSmall = (a: Action, r: ExecResult): boolean =>
  a.kind === "listDay" &&
  (r.errorName === "NoMarketsOpened" ||
    (r.errorName === "ReserveCapExceeded" && a.pending.length === 0));

/** A listing that can only wait: the reference is old because the feeds rest over a weekend or a holiday. When they write again
 *  (unix seconds), else null. */
export const waitsForFeeds = (a: Action, r: ExecResult, now: number): number | null =>
  a.kind === "listDay" && r.errorName === "ReferenceStale"
    ? calendar.feedsReopenAt(now, a.dayId)
    : null;

/** The token and day an action works on, where it has one. */
function dayOf(a: Action, s: Snapshot): { token?: Address; dayId?: number } {
  if ("dayId" in a) return { token: a.token, dayId: a.dayId };
  if (!("market" in a)) return {};
  const d = s.days.find((x) => x.markets.some((m) => m.address === a.market));
  return d ? { token: d.token, dayId: d.dayId } : {};
}

/** `:<token>:<day>` for an alert key, so that two tokens with the same trouble are two alerts; "" without a day. */
export function dayTag(a: Action, s: Snapshot): string {
  const { token, dayId } = dayOf(a, s);
  return token === undefined ? "" : `:${token}:${dayId}`;
}

/** What a refusal means for the operator, where its name does not say it. */
export const adviceFor = (errorName?: string): string =>
  errorName === "NoMarketsOpened"
    ? ": the pool is too small for any market: deposit, or lower the budgets"
    : "";

/** Actions that fail again and again in a way that is only retried. A node that answers every read and refuses one call
 *  fails no tick, and `noDayFinal` ends with the close: without this alert the day's markets could stay unsettled with
 *  nobody told. */
export class StuckActions {
  private readonly runs = new Map<string, Run>();

  constructor(private readonly alerts: AlertSink) {}

  /** After a try. An alert or a mined revert has an alert of its own: it neither counts nor ends the run. */
  record(a: Action, r: ExecResult, s: Snapshot): void {
    const key = actionKey(a);
    if (r.status === "sent" || r.status === "skipped") {
      this.end(key);
      return;
    }
    if (r.status !== "retry") return;
    const run = this.runs.get(key) ?? {
      failures: 0,
      about: { action: a.kind, key, ...dayOf(a, s) },
      raised: null,
    };
    this.runs.set(key, run);
    const poor = poolTooSmall(a, r);
    // One alert for a day, whichever of its stocks finds no room.
    const alert: Alert =
      poor && "dayId" in a
        ? { code: "poolTooSmall", suffix: String(a.dayId) }
        : { code: "action", suffix: `${a.kind}:stuck${dayTag(a, s)}` };
    if (run.raised && run.raised.code !== alert.code) this.over(run);
    // While the feeds rest a try that fails says nothing about the feed. It neither counts nor ends the run.
    if (waitsForFeeds(a, r, s.now) !== null) return;
    run.failures++;
    if (!poor && run.failures < STUCK_AFTER) return;
    // The class of the failure only: its text can be the node's. The sink lets a key through once an hour.
    const fields = { ...run.about, failures: run.failures, errorName: r.errorName ?? "unknown" };
    const fired = poor
      ? this.alerts.raise(
          "poolTooSmall",
          alert.suffix,
          "the pool is too small for the next day's markets",
          fields,
        )
      : this.alerts.raise(
          "action",
          alert.suffix,
          `keeper action keeps failing${adviceFor(r.errorName)}`,
          fields,
        );
    if (fired) run.raised = alert;
  }

  /** Ends the run of every action that is not in `due` (plannableKeys): somebody else did it, or its time has passed. */
  keep(due: Iterable<string>): void {
    const keys = new Set(due);
    for (const key of [...this.runs.keys()]) if (!keys.has(key)) this.end(key);
  }

  private end(key: string): void {
    const run = this.runs.get(key);
    this.runs.delete(key);
    if (run) this.over(run);
  }

  private over(run: Run): void {
    if (run.raised) this.alerts.resolve(run.raised.code, run.raised.suffix, run.about);
    run.raised = null;
  }
}
