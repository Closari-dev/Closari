import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  HYPERTABLES,
  migrate,
  REORG_DELETES,
  refreshPrice1m,
  SCHEMA_VERSION,
  schemaVersion,
} from "../src/index.ts";
import { freshDatabase, noPg, type TestDb } from "../src/testing.ts";

describe.skipIf(noPg())("migrations (Postgres)", () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await freshDatabase({ migrate: false });
  });
  afterAll(async () => {
    await t?.drop();
  });

  test("two runners in parallel apply once; a third run has nothing to do", async () => {
    expect(await schemaVersion(t.sql)).toBe(0);
    expect(await Promise.all([migrate(t.sql), migrate(t.sql)])).toEqual([
      SCHEMA_VERSION,
      SCHEMA_VERSION,
    ]);
    expect(await migrate(t.sql)).toBe(SCHEMA_VERSION);
    const rows = await t.sql<{ tag: string }[]>`select tag from closari_migrations order by id`;
    expect(rows.map((r) => r.tag)).toEqual(["0000_init", "0001_timescale"]);
  });

  test("three hypertables, their compression policies and the 1-minute aggregate", async () => {
    const h = await t.sql<{ n: string }[]>`
      select hypertable_name as n from timescaledb_information.hypertables
      where hypertable_schema = 'public' order by 1`;
    expect(h.map((r) => r.n)).toEqual(["pool_snapshots", "price_points", "trades"]);
    expect(h.map((r) => r.n)).toEqual([...HYPERTABLES]);
    const [c] = await t.sql<{ n: string }[]>`
      select count(*)::text as n from timescaledb_information.jobs where proc_name = 'policy_compression'`;
    expect(c?.n).toBe("3");
    const v = await t.sql<
      { v: string }[]
    >`select view_name as v from timescaledb_information.continuous_aggregates`;
    expect(v.map((r) => r.v)).toEqual(["price_1m"]);
  });

  test("the aggregate buckets price points by minute, in real time", async () => {
    const m = Buffer.alloc(20, 1);
    const tx = Buffer.alloc(32, 2);
    for (const [s, p, i] of [
      [0, "500", 0],
      [20, "700", 1],
      [59, "600", 2],
    ] as const)
      await t.sql`insert into price_points (ts, market, outcome, price_wad, trade_tx, log_index, block)
        values (to_timestamp(${1_795_608_000 + s}), ${m}, 1, ${p}, ${tx}, ${i}, 1)`;
    const [row] = await t.sql<
      { open: string; high: string; low: string; close: string; points: string }[]
    >`
      select open::text, high::text, low::text, close::text, points::text from price_1m where market = ${m}`;
    expect(row).toEqual({ open: "500", high: "700", low: "500", close: "600", points: "3" });
  });

  const M = Buffer.alloc(20, 7);
  const TX = Buffer.alloc(32, 3);
  const point = (t: TestDb, ts: number, p: string, logIndex: number, block = 1) =>
    t.sql`insert into price_points (ts, market, outcome, price_wad, trade_tx, log_index, block)
      values (to_timestamp(${ts}), ${M}, 1, ${p}, ${TX}, ${logIndex}, ${block})`;
  const bucketCount = async (t: TestDb) =>
    Number(
      (
        await t.sql<{ n: string }[]>`select count(*)::text as n from price_1m where market = ${M}`
      )[0]?.n,
    );

  test("I-2: close follows (block, log_index) when points share a timestamp", async () => {
    const ts = 1_795_700_000;
    await point(t, ts, "800", 7);
    await point(t, ts, "100", 5);
    const [row] = await t.sql<{ open: string; close: string }[]>`
      select open::text, close::text from price_1m where market = ${M} and bucket = time_bucket('1 minute', to_timestamp(${ts}))`;
    expect(row).toEqual({ open: "100", close: "800" });
  });

  test("I-1: the refresh policy keeps backfilled history (day-old and 10-minute-old points both bucket)", async () => {
    const [job] = await t.sql<{ job_id: number }[]>`
      select job_id from timescaledb_information.jobs where proc_name = 'policy_refresh_continuous_aggregate'`;
    await t.sql.unsafe(`call run_job(${job?.job_id})`); // moves the watermark to now - 1 minute
    const before = await bucketCount(t);
    const now = Math.floor(Date.now() / 1000);
    await point(t, now - 86_400, "10", 0, 2);
    await point(t, now - 600, "20", 0, 3);
    await t.sql.unsafe(`call run_job(${job?.job_id})`);
    expect(await bucketCount(t)).toBe(before + 2);
    const [m] = await t.sql<{ n: string }[]>`
      select count(*)::text as n from price_1m where market = ${M} and bucket < now() - interval '1 hour'`;
    expect(Number(m?.n)).toBeGreaterThanOrEqual(1);
  });

  test("refreshPrice1m rebuilds from a given time without a transaction", async () => {
    await refreshPrice1m(t.sql, Math.floor(Date.now() / 1000) - 2 * 86_400);
    await refreshPrice1m(t.sql);
    expect(await bucketCount(t)).toBeGreaterThanOrEqual(3);
  });

  test("M-1: every reorg-deleted table has its column indexed", async () => {
    for (const { table, column } of REORG_DELETES) {
      const rows = await t.sql<{ n: string }[]>`
        select count(*)::text as n from pg_index i
        join pg_class c on c.oid = i.indrelid and c.relname = ${table}
        join pg_attribute a on a.attrelid = c.oid and a.attnum = i.indkey[0] and a.attname = ${column}`;
      expect([table, Number(rows[0]?.n) > 0]).toEqual([table, true]);
    }
    expect(REORG_DELETES.at(-1)).toEqual({ table: "pool_snapshots", column: "read_block" });
  });

  test("M-7: indexer_meta holds one row", async () => {
    const row = async (id: number) => {
      await t.sql.unsafe(`insert into indexer_meta (id, chain_id, factory, start_block, schema_version, contracts)
        values (${id}, 1, '\\x${"11".repeat(20)}', 1, 2, '{}')`);
    };
    await expect(row(2)).rejects.toThrow(/indexer_meta_single_row/);
    await row(1);
  });

  test("M-4: a recorded tag that differs from the journal, or an unknown id, fails", async () => {
    await t.sql`update closari_migrations set tag = 'other' where id = 0`;
    await expect(migrate(t.sql)).rejects.toThrow(/recorded as other/);
    await t.sql`update closari_migrations set tag = '0000_init' where id = 0`;
    await t.sql`insert into closari_migrations (id, tag) values (9, 'future')`;
    await expect(migrate(t.sql)).rejects.toThrow(/does not know/);
    await t.sql`delete from closari_migrations where id = 9`;
    expect(await migrate(t.sql)).toBe(SCHEMA_VERSION);
  });

  test("M-4: waiting for the migration lock is bounded", async () => {
    const holder = await t.sql.reserve();
    await holder`select pg_advisory_lock(73516001)`;
    try {
      await expect(migrate(t.sql, { lockTimeoutMs: 300 })).rejects.toThrow(/timed out waiting/);
    } finally {
      await holder`select pg_advisory_unlock(73516001)`;
      holder.release();
    }
    expect(await migrate(t.sql)).toBe(SCHEMA_VERSION);
  });
});
