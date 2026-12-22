import { describe, expect, test } from "bun:test";
import { settlement } from "@closari/core";
import {
  type Backoff,
  claimBackoffs,
  nextBackoff,
  pruneQueueBackoff,
  SETTLE_RETRY_CAP,
} from "../../src/backoff.ts";
import type { ExecResult } from "../../src/executor.ts";
import {
  type Action,
  actionKey,
  claimKey,
  nextFirstSeen,
  plan,
  plannableKeys,
} from "../../src/planner.ts";
import { addr, CFG, CLOSE, D, day, MEM, snap, T1 } from "./fixtures.ts";

const submit: Action = { kind: "settleClose", token: T1, dayId: D, due: 0 };
const sweep: Action = { kind: "sweep", market: addr(0x1000), traded: false, due: 0 };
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

  test("no close round yet: wait 30 s, then 60 s; any other skip clears", () => {
    const none = r(submit, { status: "skipped", noRound: true });
    const b = nextBackoff(submit, none, undefined, 100);
    expect(b).toEqual({ until: 130, attempts: 1 });
    expect(nextBackoff(submit, none, b ?? undefined, 130)).toEqual({ until: 190, attempts: 2 });
  });

  test("retry doubles from 30 s to 10 min; alert from 60 s to 30 min", () => {
    let b = nextBackoff(sweep, r(sweep, { status: "retry" }), undefined, 0);
    expect(b).toEqual({ until: 30, attempts: 1 });
    b = nextBackoff(sweep, r(sweep, { status: "retry" }), b ?? undefined, 0);
    expect(b).toEqual({ until: 60, attempts: 2 });
    expect(
      nextBackoff(sweep, r(sweep, { status: "retry" }), { until: 0, attempts: 9 }, 0)?.until,
    ).toBe(600);
    expect(nextBackoff(sweep, r(sweep, { status: "alert" }), undefined, 0)?.until).toBe(60);
    expect(
      nextBackoff(sweep, r(sweep, { status: "reverted" }), { until: 0, attempts: 9 }, 0)?.until,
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

/** How one settleClose try ends, and how long it holds up the tick. */
type Outcome = Omit<Partial<ExecResult>, "action"> & { takes?: number };
const FAILURES: Record<string, Outcome> = {
  "no round found": { status: "skipped", noRound: true },
  "a node or network error": { status: "retry" },
  "an alert (BadRound, no gas money)": { status: "alert" },
  "a mined revert": { status: "reverted" },
  // The transaction went out and no receipt came: TX_TIMEOUT_SECONDS later the try is a retry.
  "no receipt in 120 s": { status: "retry", takes: 120 },
  // The RPC hangs: every read runs into viem's timeout before the try fails.
  "an RPC that hangs for 40 s": { status: "retry", takes: 40 },
};
const TICK = 5;
const END = settlement.SETTLE_WINDOW;

/** keeper.tick()'s loop over one unsettled day on a simulated clock, in seconds after the bell: the real planner,
 *  spare delay and backoff, from `from` until a try is sent or the settle window closes. Each tick plans with the
 *  block time it started at; a try holds the loop up for `takes` seconds. */
function settleWindow(o: {
  outcome: (at: number, n: number) => Outcome;
  from: number;
  delay: number;
}): { start: number; end: number; sent: boolean }[] {
  const cfg = { ...CFG, actionDelaySeconds: o.delay };
  const s = snap({ days: [day()] });
  const tries: { start: number; end: number; sent: boolean }[] = [];
  let backoff: Backoff | undefined;
  let firstSeen: ReadonlyMap<string, number> = new Map();
  for (let at = o.from; at <= END; at += TICK) {
    s.now = CLOSE + at;
    const mem = { ...MEM, firstSeen, backoffUntil: new Map([[KEY, backoff?.until ?? 0]]) };
    firstSeen = nextFirstSeen(firstSeen, plannableKeys(s, cfg, mem), s.now);
    const [a] = plan(s, cfg, { ...mem, firstSeen });
    if (!a) continue;
    expect(actionKey(a)).toBe(KEY);
    const { takes = 0, ...res } = o.outcome(at, tries.length);
    const sent = res.status === "sent";
    tries.push({ start: at, end: at + takes, sent });
    if (sent) return tries;
    backoff = nextBackoff(a, r(a, res), backoff, s.now, undefined, CLOSE + END) ?? undefined;
    at += takes;
  }
  return tries;
}
const KEY = actionKey(submit);
const KEEPERS = { primary: 0, "hot spare": 20 };

describe("settleClose keeps trying until the settle window closes", () => {
  const cases = Object.entries(KEEPERS).flatMap(([who, delay]) =>
    Object.entries(FAILURES).map(([what, f]) => [who, what, delay, f] as const),
  );

  test("no wait is longer than 120 s or runs past the end, after any failure and any number of them", () => {
    expect(SETTLE_RETRY_CAP).toBe(120);
    for (const f of Object.values(FAILURES))
      for (const attempts of [0, 1, 2, 5, 9, 60, 2_000]) {
        const prev = { until: 0, attempts };
        // The day is not in the snapshot: the end is unknown, the cap still holds.
        expect(nextBackoff(submit, r(submit, f), prev, 1_000)?.until).toBeLessThanOrEqual(1_120);
        for (let left = END; left >= 0; left -= left > 300 ? 97 : 1) {
          const now = CLOSE + END - left;
          const until =
            nextBackoff(submit, r(submit, f), prev, now, undefined, CLOSE + END)?.until ?? 0;
          expect(until - now).toBeGreaterThanOrEqual(0);
          expect(until - now).toBeLessThanOrEqual(120);
          expect(until - now).toBeLessThanOrEqual(left / 2);
        }
      }
  });

  test.each(cases)(
    "%s, %s all along: the last try is within 120 s of the end",
    (_, __, delay, f) => {
      for (let from = 400; from < 400 + 150; from += 7) {
        const tries = settleWindow({ outcome: () => f, from, delay });
        expect(END - (tries.at(-1)?.end ?? 0)).toBeLessThanOrEqual(120);
        // Never idle for longer than the wait, the spare's delay and one tick for each.
        let idle = 0;
        tries.forEach((t, i) => {
          idle = Math.max(idle, t.start - (tries[i - 1]?.end ?? from));
        });
        expect(idle).toBeLessThanOrEqual(120 + TICK + (delay ? delay + TICK : 0));
      }
    },
  );

  test.each(Object.entries(KEEPERS))(
    "%s, any mix of failures: the last try is within 120 s of the end",
    (_, delay) => {
      const kinds = Object.values(FAILURES);
      for (let seed = 1; seed <= 40; seed++) {
        let x = seed;
        const outcome = () => {
          x = (x * 48_271) % 2_147_483_647; // a fixed pseudo-random sequence per seed
          return kinds[x % kinds.length] as Outcome;
        };
        const tries = settleWindow({ outcome, from: 400 + seed, delay });
        expect(END - (tries.at(-1)?.end ?? 0)).toBeLessThanOrEqual(120);
      }
    },
  );

  test.each(cases)(
    "%s, %s: an outage that ends 3 minutes before the end still settles",
    (_, __, delay, f) => {
      const over = END - 180;
      // After the outage, one more failure of any kind but another missing receipt: its 120 s would use up the 3
      // minutes.
      const more = Object.values(FAILURES).filter((x) => (x.takes ?? 0) < 120);
      for (let from = 400; from < 400 + 150; from += 7) {
        for (const last of [undefined, ...more]) {
          let blip = last;
          const outcome = (at: number): Outcome => {
            if (at < over) return f;
            if (blip) {
              const b = blip;
              blip = undefined;
              return b;
            }
            return { status: "sent" };
          };
          const settled = settleWindow({ outcome, from, delay }).at(-1);
          expect(settled?.sent).toBe(true);
          expect(settled?.start).toBeGreaterThanOrEqual(over);
        }
      }
    },
  );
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
