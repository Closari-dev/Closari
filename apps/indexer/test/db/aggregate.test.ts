import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { pastConcurrentRefresh } from "@closari/db";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import { aggregateDue, aggregateJob, markAggregateDue } from "../../src/aggregate.ts";
import type { IndexerCtx } from "../../src/context.ts";
import { buildIndexer, JOB_FAIL_ALERT } from "../../src/indexer.ts";
import { resetChainTables } from "../../src/meta.ts";
import { aggregateRefreshed, dump, scenarioReader, testCtx, waitFor } from "../support/index.ts";

describe.skipIf(noPg())("price_1m: a refresh that is due is remembered until it succeeded", () => {
  const dbs: TestDb[] = [];
  let t: TestDb;
  let ix: IndexerCtx;
  let policy: () => Promise<unknown>;
  let table: string;
  beforeEach(async () => {
    t = await freshDatabase();
    dbs.push(t);
    ix = await testCtx(t, scenarioReader());
    // Timescale runs the policy by itself every minute. Here it runs only when a test says so.
    const [job] = await t.sql<
      { id: number }[]
    >`select job_id as id from timescaledb_information.jobs
      where proc_name = 'policy_refresh_continuous_aggregate'`;
    await t.sql`select alter_job(${job?.id as number}, scheduled => false)`;
    policy = () => t.sql.unsafe(`call run_job(${job?.id})`);
    expect(await pastConcurrentRefresh(policy, { attempts: 30, backoffMs: 100 })).toBe(true);
    const [m] = await t.sql<{ name: string }[]>`
      select format('%I.%I', materialization_hypertable_schema, materialization_hypertable_name) as name
      from timescaledb_information.continuous_aggregates where view_name = 'price_1m'`;
    table = m?.name as string;
  });
  afterAll(async () => {
    for (const d of dbs) await d.drop();
  });

  const HOURS_AGO = Math.floor(Date.now() / 60_000) * 60 - 7_200;
  /** A trade's price in the given minute, two hours back. */
  const point = (minute: number) =>
    t.sql`insert into price_points (ts, market, outcome, price_wad, trade_tx, log_index, block)
      values (to_timestamp(${HOURS_AGO + 60 * minute}), ${Buffer.alloc(20, 9)}, 1, 5, ${Buffer.alloc(32, 1)}, 0, 1)`;
  const remove = (minute: number) =>
    t.sql`delete from price_points where ts = to_timestamp(${HOURS_AGO + 60 * minute})`;
  const shown = async () =>
    (
      await t.sql<
        { m: number }[]
      >`select ((extract(epoch from bucket) - ${HOURS_AGO}::int) / 60)::int as m
        from price_1m order by 1`
    ).map((r) => r.m);
  /** Nobody can write the aggregate until the answer is called. */
  async function held() {
    const holder = await t.sql.reserve();
    await holder.unsafe("begin");
    await holder.unsafe(`lock table ${table} in access exclusive mode`);
    return async () => {
      await holder.unsafe("rollback");
      holder.release();
    };
  }
  /** The indexer's own refreshes go through `refresh`; every other query goes to the database as it is. */
  const through = (refresh: () => Promise<unknown>): IndexerCtx => ({
    ...ix,
    sql: new Proxy(ix.sql, {
      get: (sql, k) =>
        k === "unsafe"
          ? (q: string) => (q.startsWith("call refresh") ? refresh() : sql.unsafe(q))
          : Reflect.get(sql, k),
    }),
  });
  const waiting = async () =>
    (await t.sql`select 1 from pg_locks where not granted and relation = ${table}::regclass`)
      .length;

  test("beside the policy's own refresh it stays due, and a later tick completes it", async () => {
    await point(1);
    await point(2);
    await policy();
    await point(3); // gives the policy something to do
    const release = await held();
    const running = policy().then(() => {}); // a query starts once it is waited for
    await waitFor(async () => (await waiting()) > 0, "the policy's refresh to wait");
    await remove(1);
    await markAggregateDue(ix.db, HOURS_AGO);
    for (let i = 0; i < 5; i++) {
      await aggregateJob.run(ix);
      await Bun.sleep(30);
    }
    expect(await aggregateDue(ix.sql)).toBe(true);
    await release();
    await running;
    expect(await shown()).toContain(1); // the policy did not see the deletion
    await aggregateRefreshed(ix);
    expect(await shown()).toEqual([2, 3]);
  });

  test("a refresh that takes long holds up no tick, and only one runs at a time", async () => {
    await point(1);
    const release = await held();
    await markAggregateDue(ix.db, 0);
    let started = 0;
    const counted = through(() => {
      started++;
      return t.sql.unsafe("call refresh_continuous_aggregate('price_1m', null, null)");
    });
    await aggregateJob.run(counted);
    await waitFor(async () => (await waiting()) > 0, "the refresh to wait");
    for (let i = 0; i < 20; i++) await aggregateJob.run(counted); // each comes back, though it is held
    expect(started).toBe(1);
    expect(await aggregateDue(ix.sql)).toBe(true);
    await release();
    await aggregateRefreshed(counted);
    expect(await shown()).toEqual([1]);
  });

  test("a rewind during a refresh asks for another one, also from the same time", async () => {
    await point(1);
    await point(2);
    await policy();
    await point(3); // gives the refresh something to do
    const release = await held();
    await markAggregateDue(ix.db, HOURS_AGO);
    await aggregateJob.run(ix);
    await waitFor(async () => (await waiting()) > 0, "the refresh to wait");
    await markAggregateDue(ix.db, HOURS_AGO);
    await release();
    await waitFor(async () => (await waiting()) === 0, "the refresh to go on");
    await Bun.sleep(300); // its end is not to be seen from outside: the mark must still be there after it
    expect(await aggregateDue(ix.sql)).toBe(true);
    await remove(1);
    await aggregateRefreshed(ix);
    expect(await shown()).toEqual([2, 3]);
  });

  test("only a mark from before the refresh counts as done by it, however soon after it another one is set", async () => {
    await point(1);
    await point(2);
    await policy();
    await markAggregateDue(ix.db, HOURS_AGO);
    // A rewind right after the job has handed over: its mark is new, and its rows are not in that refresh yet. Every
    // query but the opening one is slow, so whatever the background reads by itself, it reads after the rewind.
    let refreshes = 0;
    let queries = 0;
    const counted = through(async () => {
      refreshes++;
    });
    const sql = new Proxy(counted.sql, {
      apply: async (query, self, args) => {
        if (queries++ > 0) await Bun.sleep(150);
        return Reflect.apply(query, self, args);
      },
    });
    await aggregateJob.run({ ...counted, sql });
    await remove(1);
    await markAggregateDue(ix.db, HOURS_AGO);
    await waitFor(() => refreshes === 1, "the refresh that was handed over");
    await Bun.sleep(500); // and what it does after it
    expect(await aggregateDue(ix.sql)).toBe(true);
    await aggregateRefreshed(ix);
    expect(await shown()).toEqual([2]);
  });

  test("dump() refuses to compare price_1m while a refresh is due, so a forgotten wait always fails", async () => {
    await markAggregateDue(ix.db, 0);
    await expect(dump(ix.sql)).rejects.toThrow("aggregateRefreshed");
    expect(Object.keys(await dump(ix.sql, ["trades"]))).toEqual(["trades"]);
    await aggregateRefreshed(ix);
    expect(Object.keys(await dump(ix.sql))).toContain("price_1m");
  });

  test("marks add up to the earliest time; 0 is the whole history", async () => {
    const from = async () =>
      (await t.sql`select value from service_state where key = 'indexer.aggregateFrom'`)[0]?.value;
    await markAggregateDue(ix.db, 500);
    await markAggregateDue(ix.db, 900);
    expect(Number(await from())).toBe(500);
    await markAggregateDue(ix.db, 0);
    await markAggregateDue(ix.db, 700);
    expect(Number(await from())).toBe(0);
    await aggregateRefreshed(ix);
    expect(await from()).toBeUndefined();
  });

  test("a refresh that keeps failing raises the job's alert, stays due, and recovers", async () => {
    const rc = { client: { getBlockNumber: async () => 0n } };
    ix.jobs.push(aggregateJob);
    ix.cfg = { ...ix.cfg, startBlock: 1n };
    const indexer = buildIndexer(ix, {} as never, rc as never, t.sql, async () => {});
    const alert = async () =>
      (
        await t.sql`select 1 from alerts where key = ${`jobFailed:${aggregateJob.name}`} and resolved_at is null`
      ).length;
    await t.sql`alter materialized view price_1m rename to price_1m_gone`;
    await markAggregateDue(ix.db, 0);
    for (let i = 0; i < 3 * JOB_FAIL_ALERT && !(await alert()); i++) {
      await indexer.tick();
      await Bun.sleep(100);
    }
    expect(await alert()).toBe(1);
    expect(await aggregateDue(ix.sql)).toBe(true);
    await t.sql`alter materialized view price_1m_gone rename to price_1m`;
    await waitFor(async () => {
      await indexer.tick();
      return !(await aggregateDue(ix.sql)) && (await alert()) === 0;
    }, "the refresh to succeed and its alert to clear");
  });

  test("a refresh that takes several ticks to fail counts as failing on each of them", async () => {
    await markAggregateDue(ix.db, 0);
    let fails = true;
    const slow = through(async () => {
      await Bun.sleep(200);
      if (fails) throw new Error("no space left on device");
    });
    const failed = () =>
      aggregateJob.run(slow).then(
        () => false,
        () => true,
      );
    await waitFor(failed, "the refresh to fail");
    for (let i = 0; i < 5; i++) expect(await failed()).toBe(true); // the next one is running by now
    fails = false;
    await waitFor(async () => !(await failed()), "a refresh to succeed");
    expect(await aggregateDue(ix.sql)).toBe(false);
  });

  test("--reset leaves the whole history due, so a start after it completes what it could not", async () => {
    await point(1);
    await policy();
    expect(await shown()).toEqual([1]);
    await resetChainTables(t.sql);
    expect(await aggregateDue(ix.sql)).toBe(true);
    expect(await shown()).toEqual([1]); // the source rows are gone, the aggregate still shows them
    await aggregateRefreshed(ix);
    expect(await shown()).toEqual([]);
  });
});
