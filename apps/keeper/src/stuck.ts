import type { AlertSink } from "@closari/service";
import type { Address } from "viem";
import type { ExecResult } from "./executor.ts";
import { type Action, actionKey } from "./planner.ts";
import type { Snapshot } from "./snapshot.ts";

/** Retries in a row that alert. The waits between them add up to 5.5 minutes for settleClose and 7.5 for the rest. */
export const STUCK_AFTER = 5;

type Run = {
  failures: number;
  about: Record<string, unknown>;
  suffix: string;
  raised: boolean;
};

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
      suffix: `${a.kind}:stuck${dayTag(a, s)}`,
      raised: false,
    };
    this.runs.set(key, run);
    run.failures++;
    if (run.failures < STUCK_AFTER) return;
    // The class of the failure only: its text can be the node's. The sink lets a key through once an hour.
    const fired = this.alerts.raise(
      "action",
      run.suffix,
      `keeper action keeps failing${adviceFor(r.errorName)}`,
      {
        ...run.about,
        failures: run.failures,
        errorName: r.errorName ?? "unknown",
      },
    );
    run.raised ||= fired;
  }

  /** Ends the run of every action that is not in `due` (plannableKeys): somebody else did it, or its time has passed. */
  keep(due: Iterable<string>): void {
    const keys = new Set(due);
    for (const key of [...this.runs.keys()]) if (!keys.has(key)) this.end(key);
  }

  private end(key: string): void {
    const run = this.runs.get(key);
    this.runs.delete(key);
    if (run?.raised) this.alerts.resolve("action", run.suffix, run.about);
  }
}
