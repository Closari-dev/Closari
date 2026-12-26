import { describe, expect, test } from "bun:test";
import { createAlerts } from "@closari/service";
import { calendarMismatches, RpcWatch, runMonitor } from "../../src/monitor.ts";
import type { Snapshot } from "../../src/snapshot.ts";
import {
  addr,
  CLOSE,
  D,
  day,
  expired,
  finishedDay,
  market,
  OPEN,
  settled,
  snap,
  T1,
  T2,
} from "./fixtures.ts";

const mcfg = { reserveWei: 10n ** 16n, reservedAlertBps: 3_500, listEarlyClose: false };
const quiet = () => createAlerts({ log: () => {}, clock: () => 0 });
const base = {
  history: 0n,
  newTrades: [],
  blockTime: async () => 0,
  forced: [],
  refusal: () => undefined,
  closeRefusal: () => undefined,
  nameOf: (t: string) => t,
  tokenSince: async () => undefined,
  foundAt: () => undefined,
  marketMissing: false,
  claimsWait: false,
  gasPrice: 0n,
  oneTie: () => {},
};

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
    expect(a.sent.find((x) => x.key === `noDayFinal:${T2}:${D}`)?.msg).toContain(
      "has no result for 2026-11-25 7 minutes after the bell: no transaction has settled it.",
    );
    expect(keys).not.toContain(`noDayFinal:${T1}:${D}`);
    expect(a.sent.find((x) => x.key === `dayVoid:${T1}:${D}`)?.msg).toBe("day void: NO_PRICE");
    expect(keys).toContain(`tieZone:${T1}:${D - 1}`);
    expect(keys).not.toContain(`tieZone:${T1}:${D - 2}`);
    const early = quiet();
    await runMonitor({ ...base, s: snap({ now: CLOSE + 419, days: [pending] }) }, mcfg, early);
    expect(early.sent).toEqual([]);
  });

  test("one tied market is a note, whatever the number of markets; two of a stock's three are a warning", async () => {
    const tied = (dayId: number, ties: number, of: number, open = 0) =>
      finishedDay({
        dayId,
        markets: Array.from({ length: of }, (_, i) =>
          i < open
            ? market(i)
            : market(i, {
                state: i < open + ties ? 2 : 1,
                voidReason: i < open + ties ? 3 : 0,
                live: false,
              }),
        ),
      });
    const run = async (...days: Snapshot["days"]) => {
      const a = quiet();
      const notes: string[] = [];
      const oneTie = (key: string) => void notes.push(key);
      await runMonitor({ ...base, oneTie, s: snap({ now: CLOSE + 420, days }) }, mcfg, a);
      return [notes, a.sent.map((x) => x.key)];
    };
    const key = (d: number) => `${T1}:${d}`;
    // The small launch: one market a stock.
    expect(await run(tied(D - 1, 1, 1))).toEqual([[key(D - 1)], []]);
    expect(await run(tied(D - 1, 0, 1))).toEqual([[], []]);
    // Nine markets a day are three of each stock.
    expect(await run(tied(D - 1, 1, 3))).toEqual([[key(D - 1)], []]);
    expect(await run(tied(D - 1, 2, 3))).toEqual([[], [`tieZone:${key(D - 1)}`]]);
    expect(await run(tied(D - 1, 3, 3))).toEqual([[], [`tieZone:${key(D - 1)}`]]);
    // A quarter of the day's markets is not more than a quarter.
    expect(await run(tied(D - 1, 2, 8))).toEqual([[], []]);
    // Not before all of them have ended.
    expect(await run(tied(D - 1, 2, 3, 1))).toEqual([[], []]);
  });

  test("requests that will cost more than the wallet has for them are critical while there is time to send gas money", async () => {
    const [reserve, price] = [5n * 10n ** 14n, 20_000_000n]; // 0.0005 ETH, 0.02 gwei
    const run = async (queued: number, balance: bigint) => {
      const a = quiet();
      const s = snap({ now: CLOSE - 20_000 });
      const pool = { ...s.pool, queued, maturedQueuePending: false };
      const cfg = { ...mcfg, reserveWei: reserve };
      await runMonitor({ ...base, gasPrice: price, s: { ...s, pool, balance } }, cfg, a);
      return a.sent.map((x) => x.key);
    };
    const start = 3n * 10n ** 15n; // 0.003 ETH
    // As many as a pool of 10,000 USDC can make: twice from a full wallet, and named before the third evening.
    expect(await run(1_000, start)).toEqual([]);
    expect(await run(1_000, (start * 6n) / 10n)).toEqual([]);
    expect(await run(1_000, (start * 5n) / 10n)).toEqual(["balance:queue"]);
    // An ordinary day has a few of them, or none, and says nothing down to the reserve.
    expect(await run(5, reserve)).toEqual([]);
    expect(await run(0, reserve)).toEqual([]);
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
      return OPEN + Number(bn) - 80;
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
    const early = snap({ ...s, now: OPEN - 1 });
    await runMonitor({ ...base, s: early, newTrades: trades(70n), blockTime }, mcfg, quiet());
    expect(read).toEqual([79n]);
  });

  describe("the two RPCs", () => {
    const NOW = 100_000;
    /** Heads by their age in seconds; null: silent. */
    const heads = (primary: number | null, secondary: number | null) => {
      const at = (age: number | null) =>
        age === null ? null : { number: BigInt(NOW - age), timestamp: BigInt(NOW - age) };
      return { primary: at(primary), secondary: at(secondary) };
    };
    const left = (h: Parameters<RpcWatch["check"]>[0], now: number | null = NOW) =>
      new RpcWatch(quiet()).check(h, now);

    test("both answer: the one more than 30 seconds behind is left alone", () => {
      expect(left(undefined)).toBeNull();
      expect(left(heads(30, 0))).toBeNull();
      expect(left(heads(31, 0))).toBe("primary");
      expect(left(heads(0, 31))).toBe("secondary");
      // Both stand still: the newer one, and the head's own alert says the rest.
      expect(left(heads(5_000, 4_000))).toBe("primary");
    });

    test("one is silent: passed over for one that is current, asked when the other one stands still", () => {
      expect(left(heads(null, 120))).toBe("primary");
      expect(left(heads(120, null))).toBe("secondary");
      expect(left(heads(null, 121))).toBe("secondary");
      expect(left(heads(121, null))).toBe("primary");
      expect(left(heads(null, null))).toBeNull();
      // Where the chain does not keep the time nobody can tell: whoever answers is taken for current.
      expect(left(heads(null, 5_000), null)).toBe("primary");
    });

    test("a head more than a minute ahead counts for nothing, unless both are: then this clock is behind", () => {
      expect(left(heads(0, -60))).toBe("primary"); // 60 s newer, and still believed
      expect(left(heads(0, -61))).toBe("secondary");
      expect(left(heads(-3_600, 5_000))).toBe("primary");
      expect(left(heads(null, -3_600))).toBeNull();
      expect(left(heads(-3_600, -3_601))).toBeNull();
    });

    test("one of another chain is never used, and is named at once", () => {
      const a = quiet();
      const w = new RpcWatch(a);
      expect(w.check({ ...heads(null, null), secondary: "otherChain" }, NOW)).toBe("secondary");
      expect(w.check({ ...heads(5_000, 5_000), primary: "otherChain" }, NOW)).toBe("primary");
      expect(a.sent.map((x) => x.key)).toEqual(["rpcDown:secondary", "rpcDown:primary"]);
      expect(a.sent[0]?.msg).toContain("another chain");
    });

    test("one that is silent for three ticks is reported, and after an answer the count starts again", () => {
      const a = quiet();
      const w = new RpcWatch(a);
      const silent = (n: number) => {
        for (let i = 0; i < n; i++) w.check(heads(null, 0), NOW);
      };
      silent(2);
      expect(a.sent).toEqual([]);
      silent(1);
      expect(a.sent.map((x) => x.key)).toEqual(["rpcDown:primary"]);
      w.check(heads(0, 0), NOW);
      silent(2);
      expect(a.sent).toHaveLength(1);
      silent(1);
      expect(a.sent).toHaveLength(2);
    });
  });

  test("low balance, high reserve and a forced listing", async () => {
    const a = quiet();
    const s = snap({
      balance: 1n,
      pool: {
        tradedLive: 0n,
        tradedElsewhere: 0,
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

  describe("a day that nobody listed in time", () => {
    const missed = { token: T1, dayId: D, openTs: OPEN, closeTs: CLOSE, skipped: false };
    const run = async (
      o: Partial<Snapshot> = {},
      inp: object = {},
      cfg: Partial<typeof mcfg> = {},
    ) => {
      const a = quiet();
      const s = snap({ now: OPEN - 3_595, unlisted: [missed], ...o });
      await runMonitor({ ...base, s, ...inp }, { ...mcfg, ...cfg }, a);
      return a.sent;
    };

    test("alerts with the last refusal, and with what NoMarketsOpened means", async () => {
      const refusal = (key: string) =>
        key === `${T1}:${D}` ? "NoMarketsOpened" : expect.unreachable();
      expect(await run({}, { refusal })).toEqual([
        {
          key: `dayNotListed:${T1}:${D}`,
          msg: "nobody listed this day by an hour before its session, and it can no longer be listed: the pool is too small for any market: deposit, or lower the budgets",
        },
      ]);
      const [other] = await run({}, { refusal: () => "SweepsPending" });
      expect(other?.msg).toBe(
        "nobody listed this day by an hour before its session, and it can no longer be listed",
      );
    });

    test("not when the keeper should not have listed it", async () => {
      expect(await run({ unlisted: [{ ...missed, skipped: true }] })).toEqual([]);
      expect(await run({ listingPaused: true })).toEqual([]);
      expect(await run({ tokens: [{ token: T1, listed: false }] })).toEqual([]);
      const early = { ...missed, closeTs: OPEN + 12_600 };
      expect(await run({ unlisted: [early] })).toEqual([]);
      expect(await run({ unlisted: [early] }, {}, { listEarlyClose: true })).toHaveLength(1);
    });

    test("nor for a token that joined too late; when that cannot be read, it alerts", async () => {
      expect(await run({}, { tokenSince: async () => OPEN - 3_600 })).toEqual([]);
      expect(await run({}, { tokenSince: async () => OPEN - 3_601 })).toHaveLength(1);
      const failing = async () => {
        throw new Error("no such block");
      };
      expect(await run({}, { tokenSince: failing })).toHaveLength(1);
    });
  });

  test("a traded market that is not swept three hours after the bell is named; an old one after ten minutes", async () => {
    const m = market(0, { state: 1, traded: true });
    const d = day({ close: settled(), markets: [m], marketCount: 1 });
    const keys = async (now: number, o: object = {}, markets = [m]) => {
      const a = quiet();
      const s = snap({ now, days: [{ ...d, markets }] });
      await runMonitor({ ...base, s, ...o }, mcfg, a);
      return a.sent.map((x) => x.key).filter((x) => x.startsWith("marketNotSwept"));
    };
    const late = CLOSE + 10_800;
    expect(await keys(late - 1)).toEqual([]);
    expect(await keys(late)).toEqual([`marketNotSwept:${m.address}`]);
    // Untraded markets do not hold up a listing.
    expect(await keys(late, {}, [{ ...m, traded: false }])).toEqual([]);
    const found = { foundAt: () => late + 1_000 };
    expect(await keys(late + 1_599, found)).toEqual([]);
    expect(await keys(late + 1_600, found)).toEqual([`marketNotSwept:${m.address}`]);
    expect(await keys(OPEN, { marketMissing: true })).toEqual(["marketNotSwept"]);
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

test("a day without a result: which stock, why, that every listing waits, and what comes by itself", async () => {
  const s = snap({ now: CLOSE + 420, days: [day({ markets: [market(0)], marketCount: 1 })] });
  const a = quiet();
  const inp = { ...base, s, nameOf: () => "INTC", closeRefusal: () => "FeedUnreadable" };
  await runMonitor(inp, mcfg, a);
  const [one] = a.sent.filter((x) => x.key.startsWith("noDayFinal"));
  for (const part of [
    "INTC has no result for",
    "7 minutes after the bell: FeedUnreadable.",
    "no stock's next day can be listed",
    "the keeper goes on by itself",
    "voids the day (NO_PRICE), sweeps its markets and lists all stocks",
  ])
    expect(one?.msg).toContain(part);
});
