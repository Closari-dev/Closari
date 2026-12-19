import { describe, expect, test } from "bun:test";
import { type Backoff, claimBackoffs, nextBackoff, pruneQueueBackoff } from "../../src/backoff.ts";
import type { ExecResult } from "../../src/executor.ts";
import { type Action, claimKey } from "../../src/planner.ts";
import { addr, D, T1 } from "./fixtures.ts";

const submit: Action = { kind: "submitClose", token: T1, dayId: D, minTier: 1, due: 0 };
const improve: Action = { kind: "submitClose", token: T1, dayId: D, minTier: 3, due: 0 };
const payout: Action = { kind: "claimWithdrawal", receiver: addr(9), due: 0 };
const M = addr(0x1000);
const [A1, A2, A3] = [addr(0x51), addr(0xabc2), addr(0x53)];
const many: Action = { kind: "claimMany", market: M, chunk: 0, accounts: [A1, A2, A3], due: 0 };
const r = (action: Action, o: Partial<ExecResult>): ExecResult => ({
  action,
  status: "sent",
  ...o,
});

describe("nextBackoff", () => {
  test("a clean send clears; a benign skip clears", () => {
    expect(nextBackoff(submit, r(submit, {}), { until: 9, attempts: 3 }, 100)).toBeNull();
    expect(
      nextBackoff(
        submit,
        r(submit, { status: "skipped", errorName: "AlreadyFinal" }),
        undefined,
        100,
      ),
    ).toBeNull();
  });

  test("no price: an initial submission retries next tick, an improvement waits 30 s", () => {
    expect(
      nextBackoff(submit, r(submit, { status: "skipped", noPrice: true }), undefined, 100),
    ).toBeNull();
    expect(
      nextBackoff(improve, r(improve, { status: "skipped", noPrice: true }), undefined, 100),
    ).toEqual({ until: 130, attempts: 1 });
  });

  test("retry doubles from 30 s to 10 min; alert from 60 s to 30 min", () => {
    let b = nextBackoff(submit, r(submit, { status: "retry" }), undefined, 0);
    expect(b).toEqual({ until: 30, attempts: 1 });
    b = nextBackoff(submit, r(submit, { status: "retry" }), b ?? undefined, 0);
    expect(b).toEqual({ until: 60, attempts: 2 });
    expect(
      nextBackoff(submit, r(submit, { status: "retry" }), { until: 0, attempts: 9 }, 0)?.until,
    ).toBe(600);
    expect(nextBackoff(submit, r(submit, { status: "alert" }), undefined, 0)?.until).toBe(60);
    expect(
      nextBackoff(submit, r(submit, { status: "reverted" }), { until: 0, attempts: 9 }, 0)?.until,
    ).toBe(1_800);
  });

  test("a payout refused again waits 10 min, doubling to 24 h", () => {
    expect(nextBackoff(payout, r(payout, { deferred: 1 }), undefined, 0)).toEqual({
      until: 600,
      attempts: 1,
    });
    expect(
      nextBackoff(payout, r(payout, { deferred: 1 }), { until: 600, attempts: 1 }, 600),
    ).toEqual({ until: 1_800, attempts: 2 });
    expect(
      nextBackoff(payout, r(payout, { deferred: 1 }), { until: 0, attempts: 20 }, 0)?.until,
    ).toBe(86_400);
  });

  test("a processQueue with deferrals leaves the queue key alone (receivers retry via claimWithdrawal)", () => {
    const queue: Action = { kind: "processQueue", maxItems: 20, due: 0 };
    expect(nextBackoff(queue, r(queue, { deferred: 2, processed: 2 }), undefined, 0)).toBeNull();
    expect(
      nextBackoff(queue, r(queue, { deferred: 1, processed: 1 }), { until: 900, attempts: 2 }, 0),
    ).toBeNull();
    expect(nextBackoff(queue, r(queue, { status: "retry" }), undefined, 0)).toEqual({
      until: 30,
      attempts: 1,
    });
    expect(nextBackoff(queue, r(queue, { status: "alert" }), undefined, 0)).toEqual({
      until: 60,
      attempts: 1,
    });
  });

  test("a processQueue that processed nothing backs off 10 min, doubling to 24 h", () => {
    const queue: Action = { kind: "processQueue", maxItems: 20, due: 0 };
    expect(nextBackoff(queue, r(queue, { processed: 0 }), undefined, 100)).toEqual({
      until: 700,
      attempts: 1,
    });
    expect(
      nextBackoff(queue, r(queue, { processed: 0 }), { until: 700, attempts: 1 }, 700),
    ).toEqual({ until: 1_900, attempts: 2 });
    expect(
      nextBackoff(queue, r(queue, { processed: 0 }), { until: 0, attempts: 20 }, 0)?.until,
    ).toBe(86_400);
    // A queue that moved clears the key, even after earlier stalls.
    expect(
      nextBackoff(queue, r(queue, { processed: 1 }), { until: 1_900, attempts: 2 }, 0),
    ).toBeNull();
    // A count only matters for processQueue.
    expect(nextBackoff(submit, r(submit, { processed: 0 }), undefined, 0)).toBeNull();
  });

  test("a processQueue no-op records the pool's free cash and queue head", () => {
    const queue: Action = { kind: "processQueue", maxItems: 20, due: 0 };
    const pool = { freeCash: 500n, queueHead: 3n };
    expect(nextBackoff(queue, r(queue, { processed: 0 }), undefined, 100, pool)).toEqual({
      until: 700,
      attempts: 1,
      pool,
    });
    // Only the queue backoff carries the pool state.
    expect(nextBackoff(payout, r(payout, { deferred: 1 }), undefined, 0, pool)).toEqual({
      until: 600,
      attempts: 1,
    });
  });

  test("a claimMany with deferrals leaves its chunk key alone (backoff is per account)", () => {
    const res = r(many, { deferred: 1, deferredAccounts: [A2] });
    expect(nextBackoff(many, res, undefined, 0)).toBeNull();
    expect(nextBackoff(many, res, { until: 900, attempts: 2 }, 0)).toBeNull();
    // A failed claimMany still backs off the chunk.
    expect(nextBackoff(many, r(many, { status: "retry" }), undefined, 0)).toEqual({
      until: 30,
      attempts: 1,
    });
    expect(nextBackoff(many, r(many, { status: "reverted" }), undefined, 0)).toEqual({
      until: 60,
      attempts: 1,
    });
  });
});

describe("claimBackoffs", () => {
  test("a deferred account waits 10 min, doubling to 24 h; the paid accounts are cleared", () => {
    const prev = new Map([
      [claimKey(M, A1), { until: 500, attempts: 1 }],
      [claimKey(M, A3), { until: 0, attempts: 20 }],
    ]);
    const res = r(many, { deferred: 2, deferredAccounts: [A2, A3] });
    const out = claimBackoffs(many, res, prev, 1_000);
    expect(out).toEqual(
      new Map([
        [claimKey(M, A1), null],
        [claimKey(M, A2), { until: 1_600, attempts: 1 }],
        [claimKey(M, A3), { until: 87_400, attempts: 21 }],
      ]),
    );
  });

  test("the second deferral of an account doubles its wait", () => {
    const prev = new Map([[claimKey(M, A2), { until: 600, attempts: 1 }]]);
    const out = claimBackoffs(many, r(many, { deferred: 1, deferredAccounts: [A2] }), prev, 600);
    expect(out.get(claimKey(M, A2))).toEqual({ until: 1_800, attempts: 2 });
  });

  test("event accounts match the action's accounts regardless of address case", () => {
    const res = r(many, {
      deferred: 1,
      deferredAccounts: [A2.toUpperCase().replace("0X", "0x") as typeof A2],
    });
    expect(claimBackoffs(many, res, new Map(), 0).get(claimKey(M, A2))).toEqual({
      until: 600,
      attempts: 1,
    });
  });

  test("nothing changes unless a claimMany was sent", () => {
    expect(claimBackoffs(many, r(many, { status: "retry" }), new Map(), 0).size).toBe(0);
    expect(claimBackoffs(many, r(many, { status: "skipped" }), new Map(), 0).size).toBe(0);
    expect(claimBackoffs(payout, r(payout, { deferred: 1 }), new Map(), 0).size).toBe(0);
  });
});

describe("pruneQueueBackoff", () => {
  const stalled = (): Map<string, Backoff> =>
    new Map([
      ["processQueue", { until: 86_400, attempts: 9, pool: { freeCash: 500n, queueHead: 3n } }],
      ["claimTreasury", { until: 86_400, attempts: 9 }],
    ]);

  test("free cash that rose since the no-op clears the queue backoff only", () => {
    const b = stalled();
    pruneQueueBackoff(b, { freeCash: 501n, queueHead: 3n });
    expect(b.has("processQueue")).toBe(false);
    expect(b.has("claimTreasury")).toBe(true);
  });

  test("a queue head that moved clears the queue backoff", () => {
    const b = stalled();
    pruneQueueBackoff(b, { freeCash: 100n, queueHead: 4n });
    expect(b.has("processQueue")).toBe(false);
  });

  test("unchanged or lower free cash on the same head keeps it", () => {
    const b = stalled();
    pruneQueueBackoff(b, { freeCash: 500n, queueHead: 3n });
    pruneQueueBackoff(b, { freeCash: 400n, queueHead: 3n });
    expect(b.get("processQueue")?.attempts).toBe(9);
  });

  test("a queue backoff without pool state (a failed send) is left to expire", () => {
    const b = new Map<string, Backoff>([["processQueue", { until: 60, attempts: 1 }]]);
    pruneQueueBackoff(b, { freeCash: 10n ** 18n, queueHead: 99n });
    expect(b.has("processQueue")).toBe(true);
  });
});
