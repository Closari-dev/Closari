import { describe, expect, test } from "bun:test";
import {
  type Action,
  actionKey,
  claimKey,
  closeFinalAt,
  nextFirstSeen,
  pipelinePending,
  plan,
  plannableKeys,
} from "../../src/planner.ts";
import {
  addr,
  CFG,
  CLOSE,
  D,
  day,
  finishedDay,
  MEM,
  market,
  OPEN,
  snap,
  T1,
  T2,
} from "./fixtures.ts";

const kinds = (a: Action[]) => a.map((x) => x.kind);
const fri = { dayId: D + 2, openTs: 1_795_789_800, closeTs: 1_795_802_400 }; // early close (13:00 ET)
const mon = { dayId: D + 5, openTs: 1_796_049_000, closeTs: 1_796_072_400 };

describe("open (UPDOWN)", () => {
  test("nothing before openTs; recordOpen from openTs", () => {
    expect(plan(snap({ now: OPEN - 1, days: [day()] }), CFG, MEM)).toEqual([]);
    expect(plan(snap({ now: OPEN, days: [day()] }), CFG, MEM)).toEqual([
      { kind: "recordOpen", token: T1, dayId: D, minTier: 1, due: OPEN },
    ]);
  });

  test("a stored B is improved inside the window, finalised after it", () => {
    const d = day({ open: { tier: 2, final: false, firstSubmitTs: OPEN + 10, dayVoid: 0 } });
    expect(plan(snap({ now: OPEN + 100, days: [d] }), CFG, MEM)).toEqual([
      { kind: "recordOpen", token: T1, dayId: D, minTier: 3, due: OPEN + 10 },
    ]);
    expect(plan(snap({ now: OPEN + 10 + 1_800, days: [d] }), CFG, MEM)).toEqual([
      { kind: "finalizeOpen", token: T1, dayId: D, due: OPEN + 10 + 1_800 },
    ]);
  });

  test("nothing stored after OPEN_WINDOW: voidNoOpen; a final open: nothing", () => {
    expect(kinds(plan(snap({ now: OPEN + 7_200, days: [day()] }), CFG, MEM))).toEqual([
      "recordOpen",
    ]);
    expect(plan(snap({ now: OPEN + 7_201, days: [day()] }), CFG, MEM)).toEqual([
      { kind: "voidNoOpen", token: T1, dayId: D, due: OPEN + 7_201 },
    ]);
    const final = day({ open: { tier: 3, final: true, firstSubmitTs: OPEN + 2, dayVoid: 0 } });
    expect(plan(snap({ now: OPEN + 100, days: [final] }), CFG, MEM)).toEqual([]);
  });

  test("no open actions for a non-trading or missing UPDOWN", () => {
    const voided = Array.from({ length: 8 }, (_, i) =>
      market(i, i === 7 ? { state: 2, voidReason: 9 } : {}),
    );
    expect(plan(snap({ now: OPEN + 5, days: [day({ markets: voided })] }), CFG, MEM)).toEqual([]);
    const noUpDown = Array.from({ length: 7 }, (_, i) => market(i));
    expect(
      plan(snap({ now: OPEN + 5, days: [day({ markets: noUpDown, marketCount: 8 })] }), CFG, MEM),
    ).toEqual([]);
  });
});

describe("close and settle", () => {
  const openFinal = { tier: 3, final: true, firstSubmitTs: OPEN + 2, dayVoid: 0 };

  test("submitClose from closeTs; voidExpired after SETTLE_WINDOW", () => {
    const d = day({ open: openFinal });
    expect(plan(snap({ now: CLOSE - 1, days: [d] }), CFG, MEM)).toEqual([]);
    expect(plan(snap({ now: CLOSE, days: [d] }), CFG, MEM)).toEqual([
      { kind: "submitClose", token: T1, dayId: D, minTier: 1, due: CLOSE },
    ]);
    expect(kinds(plan(snap({ now: CLOSE + 7_200, days: [d] }), CFG, MEM))).toEqual(["submitClose"]);
    expect(plan(snap({ now: CLOSE + 7_201, days: [d] }), CFG, MEM)).toEqual([
      { kind: "voidExpired", token: T1, dayId: D, due: CLOSE + 7_201 },
    ]);
  });

  test("a stored C: improve with minTier 2, finalise after the window", () => {
    const d = day({
      open: openFinal,
      close: { tier: 1, final: false, firstSubmitTs: CLOSE + 30, dayVoid: 0 },
    });
    expect(plan(snap({ now: CLOSE + 40, days: [d] }), CFG, MEM)).toEqual([
      { kind: "submitClose", token: T1, dayId: D, minTier: 2, due: CLOSE + 30 },
    ]);
    expect(plan(snap({ now: CLOSE + 30 + 1_800, days: [d] }), CFG, MEM)).toEqual([
      { kind: "finalizeClose", token: T1, dayId: D, due: CLOSE + 30 + 1_800 },
    ]);
  });

  test("a final close with trading markets: one settle over every slot", () => {
    const d = day({
      open: openFinal,
      close: { tier: 3, final: true, firstSubmitTs: CLOSE + 5, dayVoid: 0 },
    });
    expect(plan(snap({ now: CLOSE + 6, days: [d] }), CFG, MEM)).toEqual([
      { kind: "settle", token: T1, dayId: D, count: 8, due: CLOSE + 5 },
    ]);
  });

  test("closeFinalAt: A at submission, B/C after the window, a void after SETTLE_WINDOW", () => {
    expect(
      closeFinalAt(day({ close: { tier: 3, final: true, firstSubmitTs: CLOSE + 5, dayVoid: 0 } })),
    ).toBe(CLOSE + 5);
    expect(
      closeFinalAt(day({ close: { tier: 2, final: true, firstSubmitTs: CLOSE + 5, dayVoid: 0 } })),
    ).toBe(CLOSE + 1_805);
    expect(
      closeFinalAt(day({ close: { tier: 0, final: true, firstSubmitTs: 0, dayVoid: 6 } })),
    ).toBe(CLOSE + 7_201);
  });
});

describe("distribute, sweep, queue", () => {
  const closed = { tier: 3, final: true, firstSubmitTs: CLOSE + 5, dayVoid: 0 };

  test("distribute every resolved market with fees; sweeps wait for the next tick", () => {
    const ms = Array.from({ length: 8 }, (_, i) =>
      market(i, { state: 1, traded: i < 2, feeEscrow: i < 2 ? 1_000n : 0n }),
    );
    const a = plan(
      snap({ now: CLOSE + 60, days: [day({ close: closed, open: closed, markets: ms })] }),
      CFG,
      MEM,
    );
    expect(kinds(a)).toEqual(["distribute", "distribute"]);
  });

  test("then sweeps: untraded first, traded last; a voided market with fees is swept", () => {
    const ms = Array.from({ length: 8 }, (_, i) =>
      market(i, {
        state: i === 3 ? 2 : 1,
        traded: i === 0 || i === 3,
        feeEscrow: i === 3 ? 500n : 0n,
      }),
    );
    const a = plan(
      snap({ now: CLOSE + 60, days: [day({ close: closed, open: closed, markets: ms })] }),
      CFG,
      MEM,
    );
    expect(kinds(a).every((k) => k === "sweep")).toBe(true);
    const order = a.map((x) => (x.kind === "sweep" ? x.traded : null));
    expect(order).toEqual([false, false, false, false, false, false, true, true]);
  });

  test("a backed-off distribution does not hold other sweeps; its own market waits", () => {
    const ms = [market(0, { state: 1, traded: true, feeEscrow: 10n }), market(1, { state: 1 })];
    const d = day({ close: closed, open: closed, markets: ms, marketCount: 2 });
    const mem = { ...MEM, backoffUntil: new Map([[`distribute:${ms[0]?.address}`, CLOSE + 999]]) };
    const a = plan(snap({ now: CLOSE + 60, days: [d] }), CFG, mem);
    expect(a).toEqual([{ kind: "sweep", market: addr(0x1001), traded: false, due: CLOSE + 5 }]);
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
    expect(plan(snap({ now: mon.closeTs - 4_200, candidates: [cand()] }), CFG, MEM)).toEqual([]);
  });

  test("the cutoff: listing allowed at closeTs - 4,201, refused at closeTs - 4,200", () => {
    expect(kinds(plan(snap({ now: mon.closeTs - 4_201, candidates: [cand()] }), CFG, MEM))).toEqual(
      ["listDay"],
    );
    expect(plan(snap({ now: mon.closeTs - 4_200, candidates: [cand()] }), CFG, MEM)).toEqual([]);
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

  test("the spare acts only once an action has waited ACTION_DELAY_SECONDS since it first became plannable", () => {
    const d = day({ open: { tier: 3, final: true, firstSubmitTs: OPEN + 2, dayVoid: 0 } });
    const spare = { ...CFG, actionDelaySeconds: 20 };
    const key = `submitClose:${T1}:${D}`;
    const seen = (t: number) => ({ ...MEM, firstSeen: new Map([[key, t]]) });
    // Seen at the bell: due and first seen agree.
    expect(plan(snap({ now: CLOSE + 19, days: [d] }), spare, seen(CLOSE))).toEqual([]);
    expect(kinds(plan(snap({ now: CLOSE + 20, days: [d] }), spare, seen(CLOSE)))).toEqual([
      "submitClose",
    ]);
    // Never seen before: not ready this tick, however long ago it was due.
    expect(plan(snap({ now: CLOSE + 600, days: [d] }), spare, MEM)).toEqual([]);
    // First seen late (the spare started late): 20 s from then.
    expect(plan(snap({ now: CLOSE + 619, days: [d] }), spare, seen(CLOSE + 600))).toEqual([]);
    expect(kinds(plan(snap({ now: CLOSE + 620, days: [d] }), spare, seen(CLOSE + 600)))).toEqual([
      "submitClose",
    ]);
    // An improvement after the primary's submission waits 20 s after that submission (its due).
    const stored = day({
      open: d.open,
      close: { tier: 1, final: false, firstSubmitTs: CLOSE + 30, dayVoid: 0 },
    });
    expect(plan(snap({ now: CLOSE + 49, days: [stored] }), spare, seen(CLOSE))).toEqual([]);
    expect(kinds(plan(snap({ now: CLOSE + 50, days: [stored] }), spare, seen(CLOSE)))).toEqual([
      "submitClose",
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
    const closed = { tier: 3, final: true, firstSubmitTs: CLOSE + 5, dayVoid: 0 };
    const m = market(0, { state: 1 });
    const sw = (now: number) =>
      snap({ now, days: [day({ close: closed, open: closed, markets: [m], marketCount: 1 })] });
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
      },
      days: [
        finishedDay({ markets: [market(0, { state: 1, live: false, claims })], marketCount: 1 }),
      ],
    });
    expect(plannableKeys(s, { ...CFG, actionDelaySeconds: 20 }, MEM)).toEqual(["claimBounty"]);
    expect(plannableKeys(s, CFG, MEM)).toEqual(plan(s, CFG, MEM).map(actionKey));
    // A backed-off action is not plannable.
    const mem = { ...MEM, backoffUntil: new Map([["claimBounty", CLOSE + 5_000]]) };
    expect(plannableKeys(s, { ...CFG, actionDelaySeconds: 20 }, mem)).toEqual([]);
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
    const mem = { ...MEM, backoffUntil: new Map([[`recordOpen:${T1}:${D}`, OPEN + 30]]) };
    expect(plan(snap({ now: OPEN + 29, days: [d] }), CFG, mem)).toEqual([]);
    expect(kinds(plan(snap({ now: OPEN + 30, days: [d] }), CFG, mem))).toEqual(["recordOpen"]);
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
    expect(actionKey({ kind: "submitClose", token: T1, dayId: D, minTier: 2, due: 0 })).toBe(
      `submitClose:${T1}:${D}`,
    );
    expect(actionKey({ kind: "claimMany", market: addr(1), chunk: 3, accounts: [], due: 0 })).toBe(
      `claimMany:${addr(1)}:3`,
    );
    expect(actionKey({ kind: "processQueue", maxItems: 50, due: 0 })).toBe("processQueue");
  });
});
