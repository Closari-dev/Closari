import { describe, expect, test } from "bun:test";
import { createAlerts } from "@closari/service";
import { calendarMismatches, RpcWatch, runMonitor } from "../../src/monitor.ts";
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
const base = { history: 0n, newTrades: [], blockTime: async () => 0, forced: [] };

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

  test("a trade at or after the halt alerts; one from before the keeper started is history", async () => {
    const m = market(0);
    const s = snap({ now: CLOSE, days: [day({ markets: [m], marketCount: 1 })] });
    const trades = (...blocks: bigint[]) =>
      blocks.map((blockNumber) => ({ market: m.address, owner: addr(5), blockNumber }));
    // One block a second; the halt is in block 80.
    const read: bigint[] = [];
    const blockTime = async (bn: bigint) => {
      read.push(bn);
      return CLOSE - 600 + Number(bn) - 80;
    };
    const late = async (history: bigint, ...blocks: bigint[]) => {
      const a = quiet();
      read.length = 0;
      await runMonitor({ ...base, s, history, newTrades: trades(...blocks), blockTime }, mcfg, a);
      return a.sent.map((x) => x.key);
    };
    expect(await late(0n, 79n)).toEqual([]);
    expect(await late(0n, 78n, 80n, 79n, 81n)).toEqual([
      `lateTrade:${m.address}:81`,
      `lateTrade:${m.address}:80`,
    ]);
    expect(await late(80n, 79n, 80n)).toEqual([]);
    // After a gap in the logs: a thousand trades in time cost one read.
    expect(await late(0n, ...Array.from({ length: 79 }, (_, i) => BigInt(i + 1)))).toEqual([]);
    expect(read).toEqual([79n]);
    // Before the halt nothing is read at all.
    const early = snap({ ...s, now: CLOSE - 601 });
    await runMonitor({ ...base, s: early, newTrades: trades(70n), blockTime }, mcfg, quiet());
    expect(read).toEqual([79n]);
  });

  test("the two RPCs: a head gap above 20 blocks, and one that is silent for three ticks", () => {
    const a = quiet();
    const w = new RpcWatch(a);
    w.check(undefined);
    w.check({ primary: 100n, secondary: 120n });
    expect(a.sent).toEqual([]);
    w.check({ primary: 100n, secondary: 121n });
    expect(a.sent.map((x) => x.key)).toEqual(["rpcHead"]);
    const silent = { primary: null, secondary: 200n };
    w.check(silent);
    w.check(silent);
    expect(a.sent).toHaveLength(1);
    w.check(silent);
    expect(a.sent.map((x) => x.key)).toEqual(["rpcHead", "rpcDown:primary"]);
    // It answered in between: the count starts again, and a later outage alerts at once.
    w.check({ primary: 200n, secondary: 200n });
    for (let i = 0; i < 3; i++) w.check(silent);
    expect(a.sent.at(-1)?.key).toBe("rpcDown:primary");
    expect(a.sent).toHaveLength(3);
  });

  test("low balance, high reserve and a forced listing", async () => {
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
        queued: 0,
      },
      blockNumber: 100n,
    });
    const forced = [
      { kind: "listDay" as const, token: T1, dayId: D + 1, forced: true, pending: ["x"], due: 0 },
    ];
    await runMonitor({ ...base, s, forced }, mcfg, a);
    expect(a.sent.map((x) => x.key).sort()).toEqual(
      ["balance", `listForced:${T1}:${D + 1}`, "reserved"].sort(),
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
