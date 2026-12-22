// GET /v1/pool: the fields behind the pool page (return, the day's most loss, opening progress, delay in force).
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import { CONTRACTS, seedFull } from "@closari/indexer/testing";
import { createApp } from "../../src/app.ts";
import { rpcChain } from "../../src/chain.ts";
import { call, NOW, stubChain, testDeps } from "../support.ts";

const DAY = 86_400;
const E6 = 1_000_000n;
type Window = { from: number; to: number; bps: number } | null;
type Pool = {
  freeCash: string;
  poolReturn: { days7: Window; days30: Window; note: string };
  dayLoss: { date: string; markets: number; budget: string } | null;
  opening: { amount: string; heldAmount: string; listed: boolean } | null;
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
  });

  const get = async (
    t: TestDb,
    chain: Parameters<typeof stubChain>[0] = {},
    env: Record<string, string> = {},
  ): Promise<Pool> => {
    const app = createApp(testDeps(t.sql, { chain: stubChain(chain) }, env));
    const r = await call(app, "/v1/pool");
    expect(r.status).toBe(200);
    return ((await r.json()) as { data: Pool }).data;
  };
  let block = 0;
  /** A snapshot `daysAgo` with this NAV over 1,000 shares; `live` traded markets widen the two NAVs. */
  const snap = (daysAgo: number, nav: bigint, live = 0) =>
    empty.sql`insert into pool_snapshots
      (ts, read_block, trigger, missing, nav_instant, nav_deposit, total_supply, traded_live)
      values (to_timestamp(${String(NOW - daysAgo * DAY)}::double precision), ${++block}, 'tick', false,
        ${String(nav * E6)}::numeric, ${String((nav + BigInt(live) * 500n) * E6)}::numeric,
        ${String(1_000n * E6)}::numeric, ${live})`;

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

  test("opening: absent without the setting; queued withdrawals do not count; listed once a market exists", async () => {
    const env = { POOL_OPENING_USDG: "7150000000" };
    expect((await get(empty)).opening).toBeNull();
    const p = await stubChain().pool();
    const pool = async () => ({
      ...p,
      navInstant: 3_000n * E6,
      queuedAssetsEstimate: 400n * E6,
    });
    expect((await get(empty, { pool }, env)).opening).toEqual({
      amount: "7150000000",
      heldAmount: "2600000000",
      listed: false,
    });
    expect((await get(seeded, { pool }, env)).opening?.listed).toBe(true);
  });

  test("the delay in force is read from the pool's timelock; a failed read is null and hides nothing else", async () => {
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
          if (q.functionName === "limits") return [75, 4_000, 25];
          return 0n;
        },
      }) as never;
    const at = async (fail: boolean) => {
      const app = createApp(testDeps(empty.sql, { chain: rpcChain(client(fail), CONTRACTS) }));
      const r = await call(app, "/v1/pool");
      return ((await r.json()) as { data: Pool }).data;
    };
    expect((await at(false)).timelock).toEqual({ minDelaySeconds: 172_800 });
    expect(reads).toContain(`timelock@${CONTRACTS.pool}`);
    expect(reads).toContain(`minDelay@0x${"71".repeat(20)}`);
    const failed = await at(true);
    expect([failed.timelock.minDelaySeconds, failed.freeCash]).toEqual([null, "0"]);
  });
});
