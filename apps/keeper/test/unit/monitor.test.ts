import { describe, expect, test } from "bun:test";
import { createAlerts } from "../../src/alerts.ts";
import { calendarMismatches, runMonitor } from "../../src/monitor.ts";
import { addr, CLOSE, D, day, finishedDay, market, OPEN, snap, T1, T2 } from "./fixtures.ts";

const mcfg = { minBalanceWei: 10n ** 16n, reservedAlertBps: 3_500 };
const quiet = () => createAlerts({ log: () => {}, clock: () => 0 });
const base = { prevNow: null, newTrades: [], blockTime: async () => 0, head2: null, forced: [] };

describe("monitor", () => {
  test("no tier A by close + 60 s, day voids and a tie-zone share above 10%", async () => {
    const a = quiet();
    const b = finishedDay({
      token: T2,
      close: { tier: 2, final: true, firstSubmitTs: CLOSE + 5, dayVoid: 0 },
    });
    const v = finishedDay({ close: { tier: 0, final: true, firstSubmitTs: 0, dayVoid: 6 } });
    const ties = finishedDay({
      dayId: D - 1,
      markets: Array.from({ length: 8 }, (_, i) =>
        market(i, { state: i < 2 ? 2 : 1, voidReason: i < 2 ? 3 : 0, live: false }),
      ),
    });
    await runMonitor({ ...base, s: snap({ now: CLOSE + 61, days: [b, v, ties] }) }, mcfg, a);
    const keys = a.sent.map((x) => x.key);
    expect(keys).toContain(`noTierA:${T2}:${D}`);
    expect(keys).toContain(`dayVoid:${T1}:${D}`);
    expect(keys).toContain(`tieZone:${T1}:${D - 1}`);
    expect(keys).not.toContain(`noTierA:${T1}:${D - 1}`);
  });

  test("a trade after the halt, checked only for ranges after the first tick", async () => {
    const m = market(0);
    const s = snap({ now: CLOSE, days: [day({ markets: [m], marketCount: 1 })] });
    const trade = { market: m.address, owner: addr(5), blockNumber: 77n };
    const a1 = quiet();
    await runMonitor({ ...base, s, newTrades: [trade], prevNow: null }, mcfg, a1);
    expect(a1.sent.length).toBe(0);
    const a2 = quiet();
    await runMonitor(
      { ...base, s, newTrades: [trade], prevNow: CLOSE - 900, blockTime: async () => CLOSE - 599 },
      mcfg,
      a2,
    );
    expect(a2.sent.map((x) => x.key)).toEqual([`lateTrade:${m.address}:77`]);
    const a3 = quiet();
    await runMonitor(
      { ...base, s, newTrades: [trade], prevNow: CLOSE - 900, blockTime: async () => CLOSE - 601 },
      mcfg,
      a3,
    );
    expect(a3.sent.length).toBe(0);
  });

  test("low balance, high reserve, RPC head gap and a forced listing", async () => {
    const a = quiet();
    const s = snap({
      balance: 1n,
      pool: {
        tradedLive: 0n,
        maturedQueuePending: false,
        reserved: 36n,
        navInstant: 100n,
        freeCash: 1n,
        queueHead: 0n,
      },
      blockNumber: 100n,
    });
    const forced = [
      { kind: "listDay" as const, token: T1, dayId: D + 1, forced: true, pending: ["x"], due: 0 },
    ];
    await runMonitor({ ...base, s, head2: 121n, forced }, mcfg, a);
    expect(a.sent.map((x) => x.key).sort()).toEqual(
      ["balance", `listForced:${T1}:${D + 1}`, "reserved", "rpcHead"].sort(),
    );
  });

  test("calendar guard compares the on-chain sessions with the NYSE table", () => {
    expect(calendarMismatches(snap())).toEqual([]);
    const wrong = snap({
      sessions: {
        today: { dayId: D, openTs: OPEN, closeTs: CLOSE + 1 },
        tomorrow: { dayId: D + 1, openTs: 0, closeTs: 0 },
      },
    });
    expect(calendarMismatches(wrong)[0]).toContain(String(D));
  });
});
