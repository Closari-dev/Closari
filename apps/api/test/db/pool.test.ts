// GET /v1/pool: the fields behind the pool page (return, the day's most loss, who funds it, delay in force).
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { poolCopy } from "@closari/core";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import { CONTRACTS, seedFull } from "@closari/indexer/testing";
import { getAddress } from "viem";
import { createApp } from "../../src/app.ts";
import { rpcChain } from "../../src/chain.ts";
import { call, NOW, testDeps } from "../support.ts";

const DAY = 86_400;
const E6 = 1_000_000n;
type Window = { from: number; to: number; bps: number } | null;
type Change = {
  navPerShareInstant: { before: string; now: string; changeBps: number | null };
} | null;
type Pool = {
  freeCash: string;
  changes: { days7: Change; days30: Change; note: string };
  poolReturn: { days7: Window; days30: Window; note: string };
  dayLoss: { date: string; markets: number; budget: string } | null;
  funding: { depositor: string | null; note: string };
  timelock: { minDelaySeconds: number | null };
};

describe.skipIf(noPg())("the pool page's fields", () => {
  let empty: TestDb;
  let seeded: TestDb;
  beforeAll(async () => {
    empty = await freshDatabase();
    seeded = await freshDatabase();
    await seedFull(seeded);
  });
  afterAll(async () => {
    await empty?.drop();
    await seeded?.drop();
  });
  beforeEach(async () => {
    await empty.sql`delete from pool_snapshots`;
    block = 0;
  });

  const get = async (t: TestDb): Promise<Pool> => {
    const app = createApp(testDeps(t.sql));
    const r = await call(app, "/v1/pool");
    expect(r.status).toBe(200);
    return ((await r.json()) as { data: Pool }).data;
  };
  let block = 0;
  /** A snapshot `daysAgo` with this NAV over `shares`; `live` traded markets widen the two NAVs. */
  const snap = (daysAgo: number, nav: bigint, live = 0, shares = 1_000n) =>
    empty.sql`insert into pool_snapshots
      (ts, read_block, trigger, missing, nav_instant, nav_deposit, total_supply, traded_live)
      values (to_timestamp(${String(NOW - daysAgo * DAY)}::double precision), ${++block}, 'tick', false,
        ${String(nav * E6)}::numeric, ${String((nav + BigInt(live) * 500n) * E6)}::numeric,
        ${String(shares * E6)}::numeric, ${live})`;

  test("the return runs between settled moments: an open market's best or worst case never counts", async () => {
    await snap(40, 1_000n);
    await snap(8, 1_050n);
    await snap(7.5, 700n, 3);
    await snap(1, 1_029n);
    await snap(0.1, 400n, 2);
    const { poolReturn } = await get(empty);
    expect(poolReturn.days7).toEqual({ from: NOW - 8 * DAY, to: NOW - DAY, bps: -200 });
    expect(poolReturn.days30).toEqual({ from: NOW - 40 * DAY, to: NOW - DAY, bps: 290 });
    expect(poolReturn.note).toContain("not annualised and not a forecast");
  });

  describe("USDG that the depositor booked without new shares is no profit", () => {
    beforeEach(async () => {
      await empty.sql`delete from pool_events`;
    });
    /** A booking `daysAgo`, after which the pool is worth `nav`. */
    const book = async (daysAgo: number, amount: bigint, nav: bigint) => {
      await snap(daysAgo, nav, 0, 1_000n);
      await empty.sql`insert into pool_events (tx, log_index, block, block_hash, ts, kind, assets)
        values (decode(lpad(${String(block)}, 64, '0'), 'hex'), 0, ${block}, decode(repeat('00', 32), 'hex'),
          to_timestamp(${String(NOW - daysAgo * DAY)}::double precision), 'transferBooked', ${String(amount * E6)}::numeric)`;
    };
    const changes = async () => {
      const { days7, days30 } = (await get(empty)).changes;
      return [days7, days30].map((w) => w?.navPerShareInstant.changeBps ?? null);
    };

    test("the return is that of a deposit at the same moment: only what the pool won or lost after it", async () => {
      await snap(40, 1_000n);
      await snap(8, 1_000n);
      await book(3, 1_000n, 2_000n);
      await snap(1, 1_800n); // a tenth lost since the booking
      const { poolReturn } = await get(empty);
      expect([poolReturn.days7?.bps, poolReturn.days30?.bps]).toEqual([-1_000, -1_000]);
      expect(poolReturn.note).toContain("booked");
    });

    test("bigger than the pool, twice in a window, and with a deposit after it: never below -100%, never a gain", async () => {
      await snap(8, 1_000n);
      await book(6, 9_000n, 10_000n);
      await book(4, 10_000n, 20_000n);
      await snap(2, 40_000n, 0, 2_000n); // 20,000 deposited for as many shares as there were
      expect((await get(empty)).poolReturn.days7?.bps).toBe(0);
      await snap(1, 10_000n, 0, 2_000n);
      expect((await get(empty)).poolReturn.days7?.bps).toBe(-7_500);
    });

    test("the changes in value per share leave it out as well; both values stay as they are", async () => {
      // The chain stub's value per share is 1.0 now.
      await snap(31, 1_000n);
      await book(20, 1_000n, 2_000n);
      await snap(8, 2_000n);
      // Before the 7 days: only the 30-day change holds the booking.
      expect(await changes()).toEqual([-5_000, -5_000]);
      const { days30 } = (await get(empty)).changes;
      expect(days30?.navPerShareInstant).toMatchObject({ before: "1000000", now: "1000000" });
      expect((await get(empty)).changes.note).toContain("booked");
    });

    test("a booking in the block of the earlier value is in that value already", async () => {
      await book(8, 1_000n, 2_000n);
      await snap(1, 2_000n);
      expect((await get(empty)).poolReturn.days7?.bps).toBe(0);
      expect(await changes()).toEqual([-5_000, null]);
    });

    test("without the pool's value at the booking nothing is measured across it", async () => {
      await snap(31, 1_000n);
      await book(20, 1_000n, 2_000n);
      await empty.sql`update pool_snapshots set missing = true, nav_instant = null, nav_deposit = null
        where read_block = ${block}`;
      await snap(8, 2_000n);
      await snap(1, 2_000n);
      const { poolReturn } = await get(empty);
      expect([poolReturn.days7?.bps, poolReturn.days30]).toEqual([0, null]);
      expect(await changes()).toEqual([-5_000, null]);
    });
  });

  test("no return before 7 days of history, and none without a settled moment inside the window", async () => {
    expect((await get(empty)).poolReturn).toMatchObject({ days7: null, days30: null });
    await snap(6.9, 1_000n);
    await snap(1, 1_100n);
    expect((await get(empty)).poolReturn).toMatchObject({ days7: null, days30: null });
    await empty.sql`delete from pool_snapshots`;
    await snap(9, 1_000n);
    await snap(1, 1_100n, 1);
    expect((await get(empty)).poolReturn.days7).toBeNull();
  });

  test("the most a day can cost is the sum of the newest day's budgets; null before any listing", async () => {
    expect((await get(empty)).dayLoss).toBeNull();
    const day = { date: "2026-11-25", markets: 3, budget: "6000000000" };
    expect((await get(seeded)).dayLoss).toEqual(day);
    // An older day's budgets do not count.
    const [old] = await seeded.sql<{ address: Buffer }[]>`select address from markets limit 1`;
    await seeded.sql`update markets set day_id = day_id - 1 where address = ${old?.address as Buffer}`;
    try {
      const two = { ...day, markets: 2, budget: "4000000000" };
      expect((await get(seeded)).dayLoss).toEqual(two);
    } finally {
      await seeded.sql`update markets set day_id = day_id + 1 where address = ${old?.address as Buffer}`;
    }
  });

  test("the delay in force and the only depositor are read from the chain; a failed read is null and hides nothing else", async () => {
    const reads: string[] = [];
    const client = (fail: boolean) =>
      ({
        getBlock: async () => ({ number: 40n, timestamp: BigInt(NOW) }),
        readContract: async (q: { address: string; functionName: string }) => {
          reads.push(`${q.functionName}@${q.address}`);
          if (q.functionName === "timelock") return `0x${"71".repeat(20)}`;
          if (q.functionName === "minDelay") {
            if (fail) throw new Error("no answer");
            return 172_800n;
          }
          if (q.functionName === "depositor") {
            if (fail) throw new Error("no answer");
            return `0x${"de".repeat(20)}`;
          }
          if (q.functionName === "limits") return [75, 4_000, 25];
          return 0n;
        },
      }) as never;
    const at = async (fail: boolean) => {
      const app = createApp(testDeps(empty.sql, { chain: rpcChain(client(fail), CONTRACTS) }));
      const r = await call(app, "/v1/pool");
      return ((await r.json()) as { data: Pool }).data;
    };
    const read = await at(false);
    expect(read.timelock).toEqual({ minDelaySeconds: 172_800 });
    expect(read.funding).toEqual({
      depositor: getAddress(`0x${"de".repeat(20)}`),
      note: poolCopy.POOL_FUNDING,
    });
    // They served a public depositor.
    for (const gone of ["opening", "depositFreezeFrom"]) expect(gone in read).toBe(false);
    expect(reads).toContain(`depositor@${CONTRACTS.pool}`);
    expect(reads).toContain(`timelock@${CONTRACTS.pool}`);
    expect(reads).toContain(`minDelay@0x${"71".repeat(20)}`);
    const failed = await at(true);
    expect([failed.timelock.minDelaySeconds, failed.freeCash]).toEqual([null, "0"]);
    expect(failed.funding).toEqual({ depositor: null, note: poolCopy.POOL_FUNDING });
  });
});
