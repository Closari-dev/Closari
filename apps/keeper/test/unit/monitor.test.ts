import { describe, expect, test } from "bun:test";
import { createAlerts } from "@closari/service";
import { calendarMismatches, runMonitor } from "../../src/monitor.ts";
import {
  addr,
  CLOSE,
  D,
  day,
  expired,
  finishedDay,
  market,
  OPEN,
  snap,
  T1,
  T2,
} from "./fixtures.ts";

const mcfg = { minBalanceWei: 10n ** 16n, reservedAlertBps: 3_500 };
const quiet = () => createAlerts({ log: () => {}, clock: () => 0 });
const base = { prevNow: null, newTrades: [], blockTime: async () => 0, head2: null, forced: [] };

describe("monitor", () => {
  test("no DayFinal 120 s after settlement opened, day voids with their reason and a tie-zone share above 25%", async () => {
    const a = quiet();
    const pending = day({ token: T2 });
    const v = finishedDay({ close: expired() });
    const ties = finishedDay({
      dayId: D - 1,
      markets: Array.from({ length: 7 }, (_, i) =>
        market(i, { state: i < 2 ? 2 : 1, voidReason: i < 2 ? 3 : 0, live: false }),
      ),
    });
    const one = finishedDay({
      dayId: D - 2,
      markets: Array.from({ length: 7 }, (_, i) =>
        market(i, { state: i < 1 ? 2 : 1, voidReason: i < 1 ? 3 : 0, live: false }),
      ),
    });
    await runMonitor(
      { ...base, s: snap({ now: CLOSE + 420, days: [pending, v, ties, one] }) },
      mcfg,
      a,
    );
    const keys = a.sent.map((x) => x.key);
    expect(a.sent.find((x) => x.key === `noDayFinal:${T2}:${D}`)?.msg).toBe(
      "no DayFinal by the bell + 420 s (settlement opens at the bell + 300 s)",
    );
    expect(keys).not.toContain(`noDayFinal:${T1}:${D}`);
    expect(a.sent.find((x) => x.key === `dayVoid:${T1}:${D}`)?.msg).toBe("day void: NO_PRICE");
    expect(keys).toContain(`tieZone:${T1}:${D - 1}`);
    expect(keys).not.toContain(`tieZone:${T1}:${D - 2}`);
    const early = quiet();
    await runMonitor({ ...base, s: snap({ now: CLOSE + 419, days: [pending] }) }, mcfg, early);
    expect(early.sent).toEqual([]);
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
