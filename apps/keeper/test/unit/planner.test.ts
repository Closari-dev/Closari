import { describe, expect, test } from "bun:test";
import type { Address } from "viem";
import {
  type Action,
  actionKey,
  claimKey,
  closeFinalAt,
  nextFirstSeen,
  pipelinePending,
  plan,
  plannableKeys,
  runOrder,
} from "../../src/planner.ts";
import {
  addr,
  CFG,
  CLOSE,
  D,
  day,
  expired,
  finishedDay,
  MEM,
  market,
  settled,
  snap,
  T1,
  T2,
} from "./fixtures.ts";

const kinds = (a: Action[]) => a.map((x) => x.kind);
const fri = { dayId: D + 2, openTs: 1_795_789_800, closeTs: 1_795_802_400 }; // early close (13:00 ET)
const mon = { dayId: D + 5, openTs: 1_796_049_000, closeTs: 1_796_072_400 };

describe("close and settle", () => {
  test("nothing until SETTLE_DELAY after the bell; then settleClose; voidExpired after SETTLE_WINDOW", () => {
    const d = day();
    for (const now of [CLOSE, CLOSE + 1, CLOSE + 300]) {
      expect(plan(snap({ now, days: [d] }), CFG, MEM)).toEqual([]);
      expect(plannableKeys(snap({ now, days: [d] }), CFG, MEM)).toEqual([]);
    }
    expect(plan(snap({ now: CLOSE + 301, days: [d] }), CFG, MEM)).toEqual([
      { kind: "settleClose", token: T1, dayId: D, due: CLOSE + 301 },
    ]);
    expect(kinds(plan(snap({ now: CLOSE + 7_200, days: [d] }), CFG, MEM))).toEqual(["settleClose"]);
    expect(plan(snap({ now: CLOSE + 7_201, days: [d] }), CFG, MEM)).toEqual([
      { kind: "voidExpired", token: T1, dayId: D, due: CLOSE + 7_201 },
    ]);
  });

  test("a final close with trading markets: one settle over every slot", () => {
    const d = day({ close: settled() });
    expect(plan(snap({ now: CLOSE + 306, days: [d] }), CFG, MEM)).toEqual([
      { kind: "settle", token: T1, dayId: D, count: 7, due: CLOSE + 301 },
    ]);
  });

  test("closeFinalAt: a settled day from SETTLE_DELAY after the bell, an expired one after SETTLE_WINDOW", () => {
    expect(closeFinalAt(day({ close: settled() }))).toBe(CLOSE + 301);
    expect(closeFinalAt(day({ close: expired() }))).toBe(CLOSE + 7_201);
  });
});

describe("distribute, sweep, queue", () => {
  const closed = settled();

  test("distribute every resolved market with fees; sweeps wait for the next tick", () => {
    const ms = Array.from({ length: 7 }, (_, i) =>
      market(i, { state: 1, traded: i < 2, feeEscrow: i < 2 ? 1_000n : 0n }),
    );
    const a = plan(
      snap({ now: CLOSE + 360, days: [day({ close: closed, markets: ms })] }),
      CFG,
      MEM,
    );
    expect(kinds(a)).toEqual(["distribute", "distribute"]);
  });

  test("then sweeps: untraded first, traded last; a voided market with fees is swept", () => {
    const ms = Array.from({ length: 7 }, (_, i) =>
      market(i, {
        state: i === 3 ? 2 : 1,
        traded: i === 0 || i === 3,
        feeEscrow: i === 3 ? 500n : 0n,
      }),
    );
    const a = plan(
      snap({ now: CLOSE + 360, days: [day({ close: closed, markets: ms })] }),
      CFG,
      MEM,
    );
    expect(kinds(a).every((k) => k === "sweep")).toBe(true);
    const order = a.map((x) => (x.kind === "sweep" ? x.traded : null));
    expect(order).toEqual([false, false, false, false, false, true, true]);
  });

  test("a backed-off distribution does not hold other sweeps; its own market waits", () => {
    const ms = [market(0, { state: 1, traded: true, feeEscrow: 10n }), market(1, { state: 1 })];
    const d = day({ close: closed, markets: ms, marketCount: 2 });
    const mem = { ...MEM, backoffUntil: new Map([[`distribute:${ms[0]?.address}`, CLOSE + 999]]) };
    const a = plan(snap({ now: CLOSE + 360, days: [d] }), CFG, mem);
    expect(a).toEqual([{ kind: "sweep", market: addr(0x1001), traded: false, due: CLOSE + 301 }]);
  });

  test("processQueue only with nothing traded live and a matured request", () => {
    const q = (tradedLive: bigint, matured: boolean) =>
      kinds(
        plan(
          snap({
            pool: {
              tradedLive,
              maturedQueuePending: matured,
              reserved: 0n,
              navInstant: 1n,
              freeCash: 1n,
              queueHead: 0n,
              queued: 80,
            },
          }),
          CFG,
          MEM,
        ),
      );
    expect(q(0n, true)).toEqual(["processQueue"]);
    expect(q(1n, true)).toEqual([]);
    expect(q(0n, false)).toEqual([]);
  });
});

describe("listing", () => {
  const cand = (o = {}) => ({
    token: T2,
    dayId: mon.dayId,
    openTs: mon.openTs,
    closeTs: mon.closeTs,
    prevCloseTs: fri.closeTs,
    skipped: false,
    ...o,
  });

  test("lists once the previous close has passed and the pipeline is clear", () => {
    expect(plan(snap({ now: fri.closeTs - 1, candidates: [cand()] }), CFG, MEM)).toEqual([]);
    expect(plan(snap({ now: fri.closeTs + 60, candidates: [cand()] }), CFG, MEM)).toEqual([
      {
        kind: "listDay",
        token: T2,
        dayId: mon.dayId,
        forced: false,
        pending: [],
        due: fri.closeTs,
      },
    ]);
  });

  test("waits for an unfinished earlier day, then lists anyway after LIST_WAIT_SECONDS", () => {
    const stuck = finishedDay({
      token: T1,
      dayId: D,
      markets: [market(0, { state: 1, live: true, traded: true })],
      marketCount: 1,
    });
    const s = (now: number) => snap({ now, days: [stuck], candidates: [cand()] });
    expect(kinds(plan(s(fri.closeTs + 60), CFG, MEM))).toEqual(["sweep"]);
    expect(kinds(plan(s(fri.closeTs + 8_999), CFG, MEM))).toEqual(["sweep"]);
    const forced = plan(s(fri.closeTs + 9_000), CFG, MEM).find((a) => a.kind === "listDay");
    expect(forced).toMatchObject({ forced: true, due: fri.closeTs + 9_000 });
    expect(forced?.kind === "listDay" && forced.pending[0]).toContain("not swept");
  });

  test("a matured queue also holds the listing", () => {
    expect(
      pipelinePending(
        snap({
          pool: {
            tradedLive: 0n,
            maturedQueuePending: true,
            reserved: 0n,
            navInstant: 1n,
            freeCash: 1n,
            queueHead: 0n,
            queued: 80,
          },
        }),
        mon.dayId,
      ),
    ).toEqual(["withdrawal queue has matured requests"]);
  });

  test("skips early-close days unless allowed, skipped days, paused listing, unlisted assets and the cutoff", () => {
    const early = cand({
      dayId: fri.dayId,
      openTs: fri.openTs,
      closeTs: fri.closeTs,
      prevCloseTs: CLOSE,
    });
    expect(plan(snap({ now: CLOSE + 60, candidates: [early] }), CFG, MEM)).toEqual([]);
    expect(
      kinds(
        plan(snap({ now: CLOSE + 60, candidates: [early] }), { ...CFG, listEarlyClose: true }, MEM),
      ),
    ).toEqual(["listDay"]);
    const now = fri.closeTs + 60;
    expect(plan(snap({ now, candidates: [cand({ skipped: true })] }), CFG, MEM)).toEqual([]);
    expect(plan(snap({ now, listingPaused: true, candidates: [cand()] }), CFG, MEM)).toEqual([]);
    expect(
      plan(snap({ now, tokens: [{ token: T2, listed: false }], candidates: [cand()] }), CFG, MEM),
    ).toEqual([]);
    expect(plan(snap({ now: mon.openTs, candidates: [cand()] }), CFG, MEM)).toEqual([]);
  });

  test("the cutoff: listing allowed one second before the open, refused from the open on", () => {
    expect(kinds(plan(snap({ now: mon.openTs - 1, candidates: [cand()] }), CFG, MEM))).toEqual([
      "listDay",
    ]);
    for (const now of [mon.openTs, mon.openTs + 1, mon.closeTs - 1])
      expect(plan(snap({ now, candidates: [cand()] }), CFG, MEM)).toEqual([]);
  });

  test("one listing per token per tick, earliest day first", () => {
    const later = cand({ dayId: mon.dayId + 1, prevCloseTs: fri.closeTs });
    const a = plan(snap({ now: fri.closeTs + 60, candidates: [cand(), later] }), CFG, MEM);
    expect(a.map((x) => (x.kind === "listDay" ? x.dayId : 0))).toEqual([mon.dayId]);
  });
});

describe("pushes, delay and backoff", () => {
  test("bounty over the threshold, treasury once a day, owed LP payouts, trader claims in chunks", () => {
    const claims = Array.from({ length: 3 }, (_, i) => ({ account: addr(0x500 + i), amount: 1n }));
    const ms = [market(0, { state: 1, live: false, claims })];
    const s = snap({
      now: CLOSE + 4_000,
      bountyOwed: 5_000_000n,
      treasuryOwed: 1n,
      owedWithdrawals: [{ receiver: addr(0x99), amount: 7n }],
      days: [finishedDay({ markets: ms, marketCount: 1 })],
      deferredClaims: [
        { market: addr(0x777), dayId: D - 30, claims: [{ account: addr(0x501), amount: 2n }] },
      ],
    });
    const a = plan(s, { ...CFG, claimChunk: 2 }, MEM);
    expect(kinds(a)).toEqual([
      "claimBounty",
      "claimTreasury",
      "claimWithdrawal",
      "claimMany",
      "claimMany",
      "claimMany",
    ]);
    const many = a.filter((x) => x.kind === "claimMany");
    expect(many.map((x) => (x.kind === "claimMany" ? [x.chunk, x.accounts.length] : []))).toEqual([
      [0, 2],
      [1, 1],
      [0, 1],
    ]);
    expect(
      kinds(
        plan({ ...s, bountyOwed: 4_999_999n }, CFG, {
          ...MEM,
          treasuryDay: Math.floor(s.now / 86_400),
        }),
      ),
    ).not.toContain("claimBounty");
    expect(kinds(plan(s, { ...CFG, claimTraders: false }, MEM))).not.toContain("claimMany");
  });

  test("treasury at most once per UTC day", () => {
    const s = (now: number) => snap({ now, treasuryOwed: 1n });
    const today = Math.floor(CLOSE / 86_400);
    expect(kinds(plan(s(CLOSE), CFG, MEM))).toEqual(["claimTreasury"]);
    expect(plan(s(CLOSE), CFG, { ...MEM, treasuryDay: today })).toEqual([]);
    expect(plan(s((today + 1) * 86_400 - 1), CFG, { ...MEM, treasuryDay: today })).toEqual([]);
    expect(kinds(plan(s((today + 1) * 86_400), CFG, { ...MEM, treasuryDay: today }))).toEqual([
      "claimTreasury",
    ]);
  });

  test("the spare acts only once an action has waited ACTION_DELAY_SECONDS since it became plannable", () => {
    const d = day();
    const spare = { ...CFG, actionDelaySeconds: 20 };
    const key = `settleClose:${T1}:${D}`;
    const seen = (t: number) => ({ ...MEM, firstSeen: new Map([[key, t]]) });
    // Seen in the second settlement opens: due and seen time agree.
    expect(plan(snap({ now: CLOSE + 320, days: [d] }), spare, seen(CLOSE + 301))).toEqual([]);
    expect(kinds(plan(snap({ now: CLOSE + 321, days: [d] }), spare, seen(CLOSE + 301)))).toEqual([
      "settleClose",
    ]);
    // Never seen before: not ready this tick, however long ago it was due.
    expect(plan(snap({ now: CLOSE + 600, days: [d] }), spare, MEM)).toEqual([]);
    // Seen late (the spare started late): 20 s from then.
    expect(plan(snap({ now: CLOSE + 619, days: [d] }), spare, seen(CLOSE + 600))).toEqual([]);
    expect(kinds(plan(snap({ now: CLOSE + 620, days: [d] }), spare, seen(CLOSE + 600)))).toEqual([
      "settleClose",
    ]);
  });

  test("the spare does not list or sweep until 20 s after the action first became plannable", () => {
    const spare = { ...CFG, actionDelaySeconds: 20 };
    // listDay is due at the previous close, long before the spare sees it.
    const cand = {
      token: T2,
      dayId: mon.dayId,
      openTs: mon.openTs,
      closeTs: mon.closeTs,
      prevCloseTs: fri.closeTs,
      skipped: false,
    };
    const t = fri.closeTs + 3_600;
    const ls = (now: number) => snap({ now, candidates: [cand] });
    expect(plannableKeys(ls(t), spare, MEM)).toEqual([`listDay:${T2}:${mon.dayId}`]);
    const listSeen = { ...MEM, firstSeen: new Map([[`listDay:${T2}:${mon.dayId}`, t]]) };
    expect(plan(ls(t), spare, MEM)).toEqual([]);
    expect(plan(ls(t + 19), spare, listSeen)).toEqual([]);
    expect(kinds(plan(ls(t + 20), spare, listSeen))).toEqual(["listDay"]);
    // The primary lists at once.
    expect(kinds(plan(ls(t), CFG, MEM))).toEqual(["listDay"]);

    // A sweep is due at closeFinalAt, but becomes plannable only once the market is resolved.
    const closed = settled();
    const m = market(0, { state: 1 });
    const sw = (now: number) =>
      snap({ now, days: [day({ close: closed, markets: [m], marketCount: 1 })] });
    const key = `sweep:${m.address}`;
    expect(plannableKeys(sw(CLOSE + 500), spare, MEM)).toEqual([key]);
    const sweepSeen = { ...MEM, firstSeen: new Map([[key, CLOSE + 500]]) };
    expect(plan(sw(CLOSE + 500), spare, MEM)).toEqual([]);
    expect(plan(sw(CLOSE + 519), spare, sweepSeen)).toEqual([]);
    expect(kinds(plan(sw(CLOSE + 520), spare, sweepSeen))).toEqual(["sweep"]);
    expect(kinds(plan(sw(CLOSE + 500), CFG, MEM))).toEqual(["sweep"]);
  });

  test("plannableKeys: what plan would emit with the delay served; the spare's own pushes only", () => {
    const claims = [{ account: addr(0x501), amount: 1n }];
    const s = snap({
      now: CLOSE + 4_000,
      bountyOwed: 5_000_000n,
      treasuryOwed: 1n,
      owedWithdrawals: [{ receiver: addr(0x99), amount: 7n }],
      pool: {
        tradedLive: 0n,
        maturedQueuePending: true,
        reserved: 0n,
        navInstant: 1n,
        freeCash: 1n,
        queueHead: 0n,
        queued: 80,
      },
      days: [
        finishedDay({ markets: [market(0, { state: 1, live: false, claims })], marketCount: 1 }),
      ],
    });
    expect(plannableKeys(s, { ...CFG, actionDelaySeconds: 20 }, MEM)).toEqual(["claimBounty"]);
    expect(plannableKeys(s, CFG, MEM)).toEqual(plan(s, CFG, MEM).map(actionKey));
    // An action that only waits for its next try keeps its key; plan() leaves it out.
    const mem = { ...MEM, backoffUntil: new Map([["claimBounty", CLOSE + 5_000]]) };
    expect(plannableKeys(s, { ...CFG, actionDelaySeconds: 20 }, mem)).toEqual(["claimBounty"]);
    expect(plan(s, CFG, mem).map(actionKey)).not.toContain("claimBounty");
    // Once it is no longer due, its wait keeps nothing.
    const paid = { ...s, bountyOwed: 0n };
    expect(plannableKeys(paid, { ...CFG, actionDelaySeconds: 20 }, mem)).toEqual([]);
  });

  test("plannableKeys: a sweep tried before keeps its key while a distribution holds the sweeps back", () => {
    const [fees, tried, fresh] = [
      market(0, { state: 1, feeEscrow: 5n }),
      market(1, { state: 1 }),
      market(2, { state: 1 }),
    ];
    const s = snap({
      now: CLOSE + 4_000,
      days: [day({ close: settled(), markets: [fees, tried, fresh], marketCount: 3 })],
    });
    const key = `sweep:${tried.address}`;
    for (const until of [CLOSE + 3_900, CLOSE + 4_100]) {
      const mem = { ...MEM, backoffUntil: new Map([[key, until]]) };
      expect(plan(s, CFG, mem).map(actionKey)).toEqual([`distribute:${fees.address}`]);
      expect(plannableKeys(s, CFG, mem)).toEqual([`distribute:${fees.address}`, key]);
    }
  });

  test("nextFirstSeen keeps known keys, stamps new ones and drops those no longer plannable", () => {
    const prev = new Map([
      ["a", 100],
      ["b", 150],
    ]);
    expect(nextFirstSeen(prev, ["a", "c"], 200)).toEqual(
      new Map([
        ["a", 100],
        ["c", 200],
      ]),
    );
    expect(nextFirstSeen(prev, [], 200).size).toBe(0);
  });

  test("a backed-off key is skipped until its time", () => {
    const d = day();
    const mem = { ...MEM, backoffUntil: new Map([[`settleClose:${T1}:${D}`, CLOSE + 330]]) };
    expect(plan(snap({ now: CLOSE + 329, days: [d] }), CFG, mem)).toEqual([]);
    expect(kinds(plan(snap({ now: CLOSE + 330, days: [d] }), CFG, mem))).toEqual(["settleClose"]);
  });

  test("claims back off per account: a deferred account leaves its chunk until its time", () => {
    const [a, b, c] = [addr(0x501), addr(0x502), addr(0x503)];
    const claims = [a, b, c].map((account) => ({ account, amount: 1n }));
    const m = market(0, { state: 1, live: false, claims });
    const s = (now: number) => snap({ now, days: [finishedDay({ markets: [m], marketCount: 1 })] });
    const mem = { ...MEM, backoffUntil: new Map([[claimKey(m.address, b), CLOSE + 1_000]]) };
    const cfg = { ...CFG, claimChunk: 2 };
    const many = (now: number) => plan(s(now), cfg, mem).filter((x) => x.kind === "claimMany");
    expect(many(CLOSE + 999).map((x) => x.kind === "claimMany" && x.accounts)).toEqual([[a, c]]);
    expect(many(CLOSE + 1_000).map((x) => x.kind === "claimMany" && x.accounts)).toEqual([
      [a, b],
      [c],
    ]);
  });

  test("the hot spare skips the non-urgent pushes but still claims the bounty", () => {
    const claims = [{ account: addr(0x501), amount: 1n }];
    const ms = [market(0, { state: 1, live: false, claims })];
    const s = snap({
      now: CLOSE + 4_000,
      bountyOwed: 5_000_000n,
      treasuryOwed: 1n,
      owedWithdrawals: [{ receiver: addr(0x99), amount: 7n }],
      pool: {
        tradedLive: 0n,
        maturedQueuePending: true,
        reserved: 0n,
        navInstant: 1n,
        freeCash: 1n,
        queueHead: 0n,
        queued: 80,
      },
      days: [finishedDay({ markets: ms, marketCount: 1 })],
    });
    expect(kinds(plan(s, CFG, MEM))).toEqual([
      "processQueue",
      "claimBounty",
      "claimTreasury",
      "claimWithdrawal",
      "claimMany",
    ]);
    const spareMem = { ...MEM, firstSeen: new Map([["claimBounty", s.now - 20]]) };
    expect(kinds(plan(s, { ...CFG, actionDelaySeconds: 20 }, spareMem))).toEqual(["claimBounty"]);
  });

  test("action keys", () => {
    expect(actionKey({ kind: "settleClose", token: T1, dayId: D, due: 0 })).toBe(
      `settleClose:${T1}:${D}`,
    );
    expect(actionKey({ kind: "claimMany", market: addr(1), chunk: 3, accounts: [], due: 0 })).toBe(
      `claimMany:${addr(1)}:3`,
    );
    expect(actionKey({ kind: "processQueue", maxItems: 50, due: 0 })).toBe("processQueue");
  });
});

describe("runOrder", () => {
  const at = (kind: "settleClose" | "voidExpired", token: Address): Action => ({
    kind,
    token,
    dayId: D,
    due: 0,
  });
  const settle: Action = { kind: "settle", token: T1, dayId: D, count: 7, due: 0 };
  const sweep: Action = { kind: "sweep", market: addr(0x1000), traded: false, due: 0 };
  const claim: Action = { kind: "claimBounty", due: 0 };

  test("the steps that settle a day come ahead of the rest, fewest failed tries at the front", () => {
    const tries: Record<string, number> = { [actionKey(at("settleClose", T1))]: 2 };
    const order = runOrder(
      [at("settleClose", T1), settle, at("voidExpired", T2), at("settleClose", T2), sweep, claim],
      (k) => tries[k] ?? 0,
    );
    expect(order).toEqual([
      at("settleClose", T2),
      settle,
      at("voidExpired", T2),
      at("settleClose", T1),
      sweep,
      claim,
    ]);
  });

  test("the rest keeps the plan's order, whatever failed: untraded sweeps stay ahead of traded ones", () => {
    const traded: Action = { ...sweep, market: addr(0x1001), traded: true };
    expect(runOrder([sweep, traded, claim], (k) => (k.includes("1000") ? 9 : 0))).toEqual([
      sweep,
      traded,
      claim,
    ]);
  });
});

test("processQueue asks for no more than the queue holds, nor than MAX_QUEUE_ITEMS", () => {
  const asked = (queued: number) => {
    const s = snap();
    const pool = { ...s.pool, maturedQueuePending: true, queued };
    const a = plan({ ...s, pool }, CFG, MEM).find((x) => x.kind === "processQueue");
    return a?.kind === "processQueue" ? a.maxItems : undefined;
  };
  expect([asked(3), asked(50), asked(10_000)]).toEqual([3, 50, 50]);
});
