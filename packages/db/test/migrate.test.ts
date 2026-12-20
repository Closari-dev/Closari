import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { migrate, SCHEMA_VERSION, schemaVersion } from "../src/index.ts";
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
});
