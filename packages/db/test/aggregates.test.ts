import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { pastConcurrentRefresh, refreshPrice1m } from "../src/aggregates.ts";
import type { Sql } from "../src/client.ts";
import { freshDatabase, noPg, type TestDb } from "../src/testing.ts";

const fake = (errors: unknown[]) => {
  let calls = 0;
  const sql = {
    unsafe: async () => {
      calls += 1;
      const e = errors.shift();
      if (e) throw e;
    },
  } as unknown as Sql;
  return { sql, calls: () => calls };
};
const concurrent = () =>
  Object.assign(
    new Error("could not refresh continuous aggregate price_1m due to a concurrent refresh"),
    {
      code: "55P03",
    },
  );

describe("refreshPrice1m", () => {
  test("a concurrent refresh is retried and then succeeds", async () => {
    const f = fake([concurrent(), concurrent()]);
    expect(await refreshPrice1m(f.sql, null, { backoffMs: 1 })).toBe(true);
    expect(f.calls()).toBe(3);
  });

  test("a refresh that keeps colliding ends after the attempts and says so", async () => {
    const f = fake(Array.from({ length: 10 }, concurrent));
    expect(await refreshPrice1m(f.sql, null, { attempts: 3, backoffMs: 1 })).toBe(false);
    expect(f.calls()).toBe(3);
  });

  test("any other error is thrown at once, also a lock timeout with the same code", async () => {
    const timeout = Object.assign(new Error("canceling statement due to lock timeout"), {
      code: "55P03",
    });
    for (const e of [new Error("boom"), timeout]) {
      const f = fake([e]);
      await expect(refreshPrice1m(f.sql, null, { backoffMs: 1 })).rejects.toBe(e);
      expect(f.calls()).toBe(1);
    }
  });
});

describe.skipIf(noPg())("refreshPrice1m beside a refresh that is really running", () => {
  let t: TestDb;
  let policy: number;
  beforeAll(async () => {
    t = await freshDatabase();
    // Timescale starts the policy by itself every minute. Here it runs when a test says so.
    const [job] = await t.sql<{ job_id: number }[]>`select job_id from timescaledb_information.jobs
      where proc_name = 'policy_refresh_continuous_aggregate'`;
    policy = job?.job_id as number;
    await t.sql`select alter_job(${policy}, scheduled => false)`;
    expect(await pastConcurrentRefresh(() => runPolicy(), { attempts: 30, backoffMs: 100 })).toBe(
      true,
    );
  });
  afterAll(async () => {
    await t?.drop();
  });
  const runPolicy = () => t.sql.unsafe(`call run_job(${policy})`);
  const M = Buffer.alloc(20, 9);
  const DAY_AGO = Math.floor(Date.now() / 1_000) - 86_400;
  /** A point a day back: below the aggregate's watermark, so it shows only once a refresh has taken it in. */
  const point = (minute: number) =>
    t.sql`insert into price_points (ts, market, outcome, price_wad, trade_tx, log_index, block)
      values (to_timestamp(${DAY_AGO + 60 * minute}), ${M}, 1, 5, ${Buffer.alloc(32, 1)}, 0, 1)`;
  /** The minutes the aggregate shows. */
  const shown = async () =>
    (
      await t.sql<{ m: number }[]>`
        select ((extract(epoch from bucket) - ${DAY_AGO - (DAY_AGO % 60)}::int) / 60)::int as m
        from price_1m where market = ${M} order by 1`
    ).map((r) => r.m);

  /** The policy's refresh, stopped halfway: it has its window, and waits for the aggregate's table. */
  async function running() {
    const [m] = await t.sql<{ name: string }[]>`
      select format('%I.%I', materialization_hypertable_schema, materialization_hypertable_name) as name
      from timescaledb_information.continuous_aggregates where view_name = 'price_1m'`;
    const holder = await t.sql.reserve();
    await holder.unsafe("begin");
    await holder.unsafe(`lock table ${m?.name} in access exclusive mode`);
    const done = runPolicy();
    done.catch(() => {});
    const waits = async () =>
      (
        await t.sql`select 1 from pg_locks where not granted and relation = ${m?.name ?? ""}::regclass`
      ).length > 0;
    for (let i = 0; i < 250 && !(await waits()); i++) await Bun.sleep(20);
    expect(await waits()).toBe(true);
    return async () => {
      await holder.unsafe("rollback");
      holder.release();
      await done;
    };
  }

  test("it is retried until the other one is done, and takes in what was written meanwhile", async () => {
    await point(1);
    const release = await running();
    await point(2);
    const refreshed = refreshPrice1m(t.sql, null, { attempts: 100, backoffMs: 20 });
    expect(await Promise.race([refreshed, Bun.sleep(300).then(() => "still trying")])).toBe(
      "still trying",
    );
    await release();
    expect(await refreshed).toBe(true);
    expect(await shown()).toEqual([1, 2]);
  });

  test("given up, it leaves nothing out for good: the policy's next run takes in the rest", async () => {
    const own = async () => (await shown()).filter((m) => m > 10);
    await point(11);
    await runPolicy();
    await point(12);
    const release = await running();
    // Written and deleted meanwhile, as a rewind and the ingestion after it do.
    await point(13);
    await t.sql`delete from price_points where ts = to_timestamp(${DAY_AGO + 60 * 11})`;
    expect(await refreshPrice1m(t.sql, null, { attempts: 2, backoffMs: 1 })).toBe(false);
    await release();
    expect(await own()).toContain(11); // the deleted minute is still shown
    await runPolicy();
    expect(await own()).toEqual([12, 13]);
  });
});
