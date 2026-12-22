import { describe, expect, test } from "bun:test";
import { createAlerts, jsonLogger } from "@closari/service";
import type { ExecResult } from "../../src/executor.ts";
import { type Action, actionKey } from "../../src/planner.ts";
import { STUCK_AFTER, StuckActions } from "../../src/stuck.ts";
import { D, day, market, snap, T1, T2 } from "./fixtures.ts";

const settle = (token = T1): Action => ({ kind: "settle", token, dayId: D, count: 7, due: 0 });
const m = market(0, { state: 1 });
const s = snap({ days: [day({ markets: [m], marketCount: 1 })] });

function setup() {
  const lines: string[] = [];
  let now = 0;
  const alerts = createAlerts({ log: jsonLogger((l) => lines.push(l)), clock: () => now });
  const stuck = new StuckActions(alerts);
  return {
    stuck,
    fired: () => lines.map((l) => JSON.parse(l)).filter((l) => l.level === "error"),
    resolved: () => lines.map((l) => JSON.parse(l)).filter((l) => l.msg === "alert resolved"),
    at: (t: number) => {
      now = t;
    },
    run: (a: Action, n: number, r: Partial<ExecResult> = {}) => {
      for (let i = 0; i < n; i++)
        stuck.record(
          a,
          { action: a, status: "retry", errorName: "RpcRequestError", error: "the text", ...r },
          s,
        );
    },
  };
}

describe("an action that keeps failing", () => {
  test("the alert names the action, its token and day, and the kind of the last failure", () => {
    const k = setup();
    const sweep: Action = { kind: "sweep", market: m.address, traded: false, due: 0 };
    k.run(sweep, STUCK_AFTER - 1);
    expect(k.fired()).toEqual([]);
    k.run(sweep, 1, { errorName: "TimeoutError" });
    expect(k.fired()).toHaveLength(1);
    expect(k.fired()[0]).toMatchObject({
      alert: `action:sweep:stuck:${T1}:${D}`,
      action: "sweep",
      key: `sweep:${m.address}`,
      token: T1,
      dayId: D,
      failures: STUCK_AFTER,
      errorName: "TimeoutError",
    });
    expect(JSON.stringify(k.fired())).not.toContain("the text");
  });

  test.each([
    ["TooEarly", { status: "skipped", errorName: "TooEarly" }],
    ["no round yet", { status: "skipped", noRound: true }],
    ["a queue run that moved nothing", { status: "sent", processed: 0 }],
    ["a payout refused again", { status: "sent", deferred: 1 }],
  ] as [string, Partial<ExecResult>][])("%s is no failure and ends a run of them", (_, r) => {
    const k = setup();
    k.run(settle(), 20, r);
    k.run(settle(), STUCK_AFTER - 1);
    k.run(settle(), 1, r);
    k.run(settle(), STUCK_AFTER - 1);
    expect(k.fired()).toEqual([]);
  });

  test("a failure with an alert of its own neither counts nor ends the run", () => {
    const k = setup();
    k.run(settle(), 20, { status: "alert" });
    k.run(settle(), 20, { status: "reverted" });
    k.run(settle(), STUCK_AFTER - 1);
    expect(k.fired()).toEqual([]);
    k.run(settle(), 1, { status: "alert" });
    k.run(settle(), 1);
    expect(k.fired()).toHaveLength(1);
  });

  test("each action counts for itself, and the end of one does not resolve another's alert", () => {
    const k = setup();
    k.run(settle(T1), STUCK_AFTER - 1);
    k.run(settle(T2), STUCK_AFTER - 1);
    expect(k.fired()).toEqual([]);
    k.run(settle(T1), 1);
    k.run(settle(T2), 1);
    // Each token has a key of its own.
    const key = (token: string) => `action:settle:stuck:${token}:${D}`;
    expect(k.fired().map((l) => l.alert)).toEqual([key(T1), key(T2)]);
    // T1 is done while T2 is stuck: only T1's alert ends.
    k.stuck.keep([actionKey(settle(T2))]);
    expect(k.resolved().map((l) => l.alert)).toEqual([key(T1)]);
    k.run(settle(T2), 1);
    expect(k.fired()).toHaveLength(2);
  });

  test("the markets of one day share an alert: seven stuck sweeps are not seven", () => {
    const k = setup();
    const other = market(1, { state: 1 });
    const both = snap({ days: [day({ markets: [m, other], marketCount: 2 })] });
    for (let i = 0; i < STUCK_AFTER; i++)
      for (const x of [m, other]) {
        const a: Action = { kind: "sweep", market: x.address, traded: false, due: 0 };
        k.stuck.record(a, { action: a, status: "retry" }, both);
      }
    expect(k.fired().map((l) => l.alert)).toEqual([`action:sweep:stuck:${T1}:${D}`]);
  });

  test("it repeats once an hour; after it was resolved a new run of failures alerts at once", () => {
    const k = setup();
    k.run(settle(), 50);
    k.at(3_599);
    k.run(settle(), 1);
    expect(k.fired()).toHaveLength(1);
    k.at(3_600);
    k.run(settle(), 1);
    expect(k.fired()).toHaveLength(2);
    k.stuck.keep([]);
    k.stuck.keep([]);
    expect(k.resolved()).toHaveLength(1);
    k.run(settle(), STUCK_AFTER);
    expect(k.fired()).toHaveLength(3);
  });
});
