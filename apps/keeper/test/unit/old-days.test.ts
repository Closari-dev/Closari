import { describe, expect, test } from "bun:test";
import { settlement } from "@closari/core";
import type { Address } from "viem";
import { OldDays, SEARCH_DAYS, type SearchCtx } from "../../src/old-days.ts";
import { dayKey } from "../../src/snapshot.ts";
import { utcDay } from "../../src/time.ts";
import { addr, CLOSE, D, day, finishedDay, market, snap, T1, T2 } from "./fixtures.ts";

type Listed = Record<string, { live: boolean; traded: boolean }>;
/** Contracts where every day has a session that closes at the same hour, and `listed` (by dayKey) says which token-days
 *  have a market. */
function contracts(listed: Listed) {
  const keys = Object.keys(listed);
  const asked: number[] = [];
  const client = {
    readContract: async (p: { functionName: string; args: unknown[] }) => {
      if (p.functionName === "session") {
        asked.push(p.args[0] as number);
        return { closeTs: BigInt(CLOSE + ((p.args[0] as number) - D) * 86_400) };
      }
      if (p.functionName === "dayInfo") {
        const i = keys.indexOf(dayKey(p.args[0] as Address, p.args[1] as number));
        return { markets: i < 0 ? [] : [addr(0x5000 + i)] };
      }
      const m = listed[keys[Number(BigInt(p.args[0] as Address)) - 0x5000] ?? ""];
      return [0n, 0n, 0n, m?.live, m?.traded];
    },
  };
  const ctx = {
    client,
    contracts: {},
    tokens: [T1, T2],
    earliest: async () => D - 25,
    limit: 100,
  } as unknown as SearchCtx;
  return { ctx, asked };
}
const live = { live: true, traded: true };
const NOW = CLOSE + settlement.SETTLE_WINDOW + 1;
/** The pool counts one traded market; `days` are the ones the snapshot has. */
const counting = (o: Parameters<typeof snap>[0] = {}) => {
  const s = snap({ now: NOW, ...o });
  return { ...s, pool: { ...s.pool, tradedLive: 1n } };
};

describe("OldDays", () => {
  test("nothing is searched while the pool's count is zero, or one of the snapshot's days explains it", async () => {
    const { ctx, asked } = contracts({ [dayKey(T1, D - 3)]: live });
    const old = new OldDays();
    await old.search(snap({ now: NOW }), ctx);
    const known = day({ markets: [market(0, { traded: true })], marketCount: 1 });
    await old.search(counting({ days: [known] }), ctx);
    expect(asked).toEqual([]);
    // Known days without a traded market explain nothing.
    await old.search(counting({ days: [finishedDay()] }), ctx);
    expect(asked).toHaveLength(SEARCH_DAYS);
    expect([...old.found.keys()]).toEqual([dayKey(T1, D - 3)]);
  });

  test("only a market that is live and traded counts: any other holds up no listing", async () => {
    const { ctx } = contracts({
      [dayKey(T1, D - 1)]: { live: true, traded: false },
      [dayKey(T2, D - 2)]: { live: false, traded: true },
      [dayKey(T2, D - 4)]: live,
    });
    const old = new OldDays();
    await old.search(counting(), ctx);
    expect([...old.found.values()]).toEqual([{ token: T2, dayId: D - 4, foundAt: NOW }]);
  });

  test("a day that can still be settled in time is no old day", async () => {
    const { ctx } = contracts({ [dayKey(T1, D)]: live });
    const old = new OldDays();
    await old.search(counting({ now: NOW - 1 }), ctx);
    expect(old.found.size).toBe(0);
    await new OldDays().search(counting(), ctx);
    await old.search(snap({ now: NOW }), ctx); // the count was zero for a moment: it starts again
    await old.search(counting(), ctx);
    expect(old.found.size).toBe(1);
  });

  test("a count above what is known is searched for, however much of it is known", async () => {
    const { ctx, asked } = contracts({});
    const known = day({ markets: [market(0, { traded: true })], marketCount: 1 });
    const s = counting({ days: [known] });
    const old = new OldDays();
    await old.search({ ...s, pool: { ...s.pool, tradedLive: 3n, tradedElsewhere: 2 } }, ctx);
    expect(asked).toEqual([]);
    await old.search({ ...s, pool: { ...s.pool, tradedLive: 4n, tradedElsewhere: 2 } }, ctx);
    expect(asked).toHaveLength(SEARCH_DAYS);
  });

  test("two old markets, twelve days apart, are both found", async () => {
    const { ctx } = contracts({ [dayKey(T1, D - 3)]: live, [dayKey(T2, D - 15)]: live });
    const old = new OldDays();
    const s = counting();
    for (let i = 0; i < 2; i++) {
      // The snapshot of the next tick has the days found so far.
      const days = [...old.found.values()].map((d) =>
        day({ ...d, markets: [market(0, { traded: true })], marketCount: 1 }),
      );
      await old.search({ ...s, days, pool: { ...s.pool, tradedLive: 2n } }, ctx);
    }
    expect([...old.found.keys()]).toEqual([dayKey(T1, D - 3), dayKey(T2, D - 15)]);
    expect(old.notFound).toBe(false);
  });

  test("goes back a stretch at a time to the earliest day, says so, and rests for an hour", async () => {
    const { ctx, asked } = contracts({});
    const old = new OldDays();
    const from = utcDay(NOW);
    const ends: (number | undefined)[] = [];
    for (let i = 0; i < 4; i++) {
      await old.search(counting(), ctx);
      ends.push(asked.at(-1));
    }
    expect(ends).toEqual([from - 9, from - 19, D - 25, D - 25]);
    expect(new Set(asked).size).toBe(asked.length);
    expect(old.notFound).toBe(true);
    await old.search(counting({ now: NOW + 3_600 }), ctx);
    expect(asked.at(-1)).toBe(utcDay(NOW + 3_600) - 9);
    await old.search(snap({ now: NOW + 3_600 }), ctx);
    expect(old.notFound).toBe(false);
  });
});
