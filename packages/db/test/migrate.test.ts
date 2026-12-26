import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  HYPERTABLES,
  migrate,
  openDb,
  pastConcurrentRefresh,
  REORG_DELETES,
  refreshPrice1m,
  SCHEMA_VERSION,
  type Sql,
  schemaVersion,
  statements,
} from "../src/index.ts";
import { freshDatabase, noPg, ownedDatabase, type TestDb } from "../src/testing.ts";

const TAGS = [
  "0000_init",
  "0001_timescale",
  "0002_chainlink",
  "0003_api_state",
  "0004_stock_token",
];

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
    expect(rows.map((r) => r.tag)).toEqual([
      "0000_init",
      "0001_timescale",
      "0002_chainlink",
      "0003_api_state",
      "0004_stock_token",
    ]);
    expect(SCHEMA_VERSION).toBe(5);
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
    // Timescale runs the job by itself too.
    const runPolicy = async () => {
      const run = () => t.sql.unsafe(`call run_job(${job?.job_id})`);
      expect(await pastConcurrentRefresh(run, { attempts: 30, backoffMs: 100 })).toBe(true);
    };
    await runPolicy(); // moves the watermark to now - 1 minute
    const before = await bucketCount(t);
    const now = Math.floor(Date.now() / 1000);
    await point(t, now - 86_400, "10", 0, 2);
    await point(t, now - 600, "20", 0, 3);
    await runPolicy();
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

  test("M-4: waiting for another migrator is bounded", async () => {
    const holder = await t.sql.reserve();
    await holder`begin`;
    await holder`lock table closari_migrations in share row exclusive mode`;
    try {
      await expect(migrate(t.sql, { lockTimeoutMs: 300 })).rejects.toThrow(/timed out waiting/);
    } finally {
      await holder`rollback`;
      holder.release();
    }
    expect(await migrate(t.sql)).toBe(SCHEMA_VERSION);
  });

  // Every role may take an advisory lock. The API is public: a break-in there must not keep the indexer, and with it the
  // watch of the timelock, from starting.
  test("the API's role can hold up no start of the indexer: not by an advisory lock, a table lock or an open read", async () => {
    const d = await ownedDatabase();
    const ix = openDb(d.urlAs("closari_indexer"), { max: 1 });
    const api = openDb(d.urlAs("closari_api"), { max: 1 });
    try {
      expect(await migrate(ix.sql)).toBe(SCHEMA_VERSION);
      const tables = await d.sql<{ t: string }[]>`
        select tablename as t from pg_tables where schemaname = 'public'`;
      expect(tables.length).toBeGreaterThan(30);
      await api.sql.begin(async (tx) => {
        await tx`select pg_advisory_lock(73516001)`; // the lock until now
        for (const { t: name } of tables) {
          await tx.unsafe(`select 1 from "${name}" limit 1`);
          await tx.unsafe(`lock table "${name}" in access share mode`);
        }
        for (const mode of [
          "row share",
          "row exclusive",
          "share update exclusive",
          "share",
          "share row exclusive",
          "exclusive",
          "access exclusive",
        ])
          expect(
            await tx
              .savepoint((sp) => sp.unsafe(`lock table closari_migrations in ${mode} mode`))
              .catch(String),
          ).toContain("permission denied");
        expect(await migrate(ix.sql, { lockTimeoutMs: 2_000 })).toBe(SCHEMA_VERSION);
      });
      await api.sql`select pg_advisory_unlock_all()`;
    } finally {
      await ix.close();
      await api.close();
      await d.drop();
    }
  }, 60_000);

  /** What a build before this one does at its start: the advisory lock, then what the database lacks. */
  const olderBuild = async (sql: Sql, upTo: number, slow: () => Promise<void>) => {
    const conn = await sql.reserve();
    try {
      await conn`select pg_advisory_lock(73516001)`;
      await conn`create table if not exists closari_migrations (
        id integer primary key, tag text not null, applied_at timestamptz not null default now())`;
      const done = (await conn`select id from closari_migrations`).map((r) => r.id);
      for (const [id, tag] of TAGS.slice(0, upTo).entries()) {
        if (done.includes(id)) continue;
        await conn`begin`;
        try {
          for (const st of statements(tag)) await conn.unsafe(st);
          await slow();
          await conn`insert into closari_migrations (id, tag) values (${id}, ${tag})`;
          await conn`commit`;
        } catch (e) {
          await conn`rollback`;
          throw e;
        }
      }
    } finally {
      await conn`select pg_advisory_unlock(73516001)`;
      conn.release();
    }
  };
  test("an older build that migrates at the same moment: each migration once, and this one ends well", async () => {
    for (const headStart of [0, 5, 150]) {
      const d = await freshDatabase({ migrate: false });
      try {
        // The old one may fail, as it is started again by systemd; it must not harm this one or the database.
        const old = olderBuild(d.sql, 4, () => Bun.sleep(50)).catch((e) => e as Error);
        await Bun.sleep(headStart);
        expect(await migrate(d.sql)).toBe(SCHEMA_VERSION);
        await old;
        const rows = await d.sql`select tag from closari_migrations order by id`;
        expect(rows.map((r) => r.tag)).toEqual(TAGS);
        expect(await migrate(d.sql)).toBe(SCHEMA_VERSION);
        await olderBuild(d.sql, 4, async () => {}); // its second start
      } finally {
        await d.drop();
      }
    }
  }, 120_000);

  test("a migration that fails is an error, leaves nothing of itself, and is not tried for ever", async () => {
    const d = await freshDatabase({ migrate: false });
    try {
      await d.sql`create table api_state (in_the_way int)`;
      await expect(migrate(d.sql, { lockTimeoutMs: 3_000 })).rejects.toThrow(/already exists/);
      const rows = await d.sql`select tag from closari_migrations order by id`;
      expect(rows.map((r) => r.tag)).toEqual(TAGS.slice(0, 3));
      expect((await d.sql`select to_regclass('api_alerts') as t`)[0]?.t).toBeNull();
      await d.sql`drop table api_state`;
      expect(await migrate(d.sql)).toBe(SCHEMA_VERSION);
    } finally {
      await d.drop();
    }
  });

  test("a database at 0001 holding M5a rows migrates up: chain rows emptied, Pyth tables gone, new columns there", async () => {
    const d = await freshDatabase({ migrate: false });
    try {
      await d.sql`create table closari_migrations (
        id integer primary key, tag text not null, applied_at timestamptz not null default now())`;
      for (const [id, tag] of [
        [0, "0000_init"],
        [1, "0001_timescale"],
      ] as const)
        await d.sql.begin(async (tx) => {
          for (const s of statements(tag)) await tx.unsafe(s);
          await tx`insert into closari_migrations (id, tag) values (${id}, ${tag})`;
        });
      const tok = Buffer.alloc(20, 7);
      await d.sql`insert into assets (token, ticker, ticker_source, pyth_id, cl_feed, tick_price8, budget_above,
          budget_range, budget_up_down, vol_bps, listed, asset_block)
        values (${tok}, 'NVDA', 'config', ${Buffer.alloc(32, 1)}, ${Buffer.alloc(20, 2)}, 50000000, 1, 1, 1, 300, true, 1)`;
      await d.sql`insert into pyth_updates (pyth_id, publish_time, price, conf, expo, raw, source, tx, block)
        values (${Buffer.alloc(32, 1)}, now(), 1, 1, -8, ${Buffer.alloc(1)}, 'calldata', ${Buffer.alloc(32, 3)}, 5)`;
      await d.sql`insert into indexer_cursor (stream, block, hash) values ('main', 5, ${Buffer.alloc(32, 4)})`;
      await d.sql`insert into alerts (key, code, severity, source, msg, detail, first_seen, last_seen, count)
        values ('noTierA:x', 'noTierA', 'warn', 'indexer', 'm', '{}'::jsonb, now(), now(), 1),
               ('apiKey:x', 'apiKey', 'warn', 'api', 'm', '{}'::jsonb, now(), now(), 1)`;
      await d.sql`insert into service_state (key, value) values ('indexer.lastMonitor', '1'::jsonb), ('usdg.mode', '"x"'::jsonb)`;

      expect(await migrate(d.sql)).toBe(SCHEMA_VERSION);

      for (const tbl of ["assets", "indexer_cursor"])
        expect((await d.sql.unsafe(`select count(*)::int as n from ${tbl}`))[0]?.n).toBe(0);
      const gone = await d.sql<{ t: string | null }[]>`
        select to_regclass('pyth_updates')::text as t union all select to_regclass('cross_checks')::text
        union all select to_regclass('settlement_submissions')::text`;
      expect(gone.map((r) => r.t)).toEqual([null, null, null]);
      const cols = async (tbl: string) =>
        (
          await d.sql<{ c: string }[]>`select column_name as c from information_schema.columns
            where table_schema = 'public' and table_name = ${tbl} order by column_name`
        ).map((r) => r.c);
      expect(await cols("assets")).toContain("tie_band_bps");
      expect(await cols("assets")).not.toContain("pyth_id");
      expect(await cols("assets")).not.toContain("budget_up_down");
      expect(await cols("listings")).toEqual(
        expect.arrayContaining(["tie_band_bps", "ref_round_id"]),
      );
      expect(await cols("listings")).not.toContain("pyth_id");
      expect(await cols("settlements")).toEqual(
        expect.arrayContaining(["round_id", "answer", "updated_at", "latest_round_id", "settler"]),
      );
      for (const old of [
        "tier",
        "conf8",
        "publish_time",
        "first_submit_ts",
        "cl_round_id",
        "diff_bps",
        "tx",
      ])
        expect(await cols("settlements")).not.toContain(old);
      expect(await cols("proof_bundles")).toContain("rpc");
      expect(await cols("proof_bundles")).not.toContain("unavailable");
      expect(await cols("close_settlements")).toEqual(
        expect.arrayContaining([
          "round_id",
          "answer",
          "updated_at",
          "latest_round_id",
          "day_void",
          "sender",
        ]),
      );
      expect(await cols("close_rounds")).toEqual(
        expect.arrayContaining(["role", "round_id", "answer", "started_at", "updated_at", "block"]),
      );
      // The indexer's alerts and state go, as `indexer --reset` does; the API's stay.
      const keys = async (table: string) =>
        (await d.sql.unsafe(`select key from ${table} order by key`)).map((r) => r.key);
      expect([await keys("alerts"), await keys("api_alerts")]).toEqual([[], ["apiKey:x"]]);
      expect([await keys("service_state"), await keys("api_state")]).toEqual([[], ["usdg.mode"]]);
    } finally {
      await d.drop();
    }
  });

  test("0003 on a database in use: the API's state and alerts move, everything else stays, and its old rights go", async () => {
    const d = await ownedDatabase();
    const ix = openDb(d.urlAs("closari_indexer"), { max: 1 });
    const api = openDb(d.urlAs("closari_api"), { max: 1 });
    try {
      await ix.sql`create table closari_migrations (
        id integer primary key, tag text not null, applied_at timestamptz not null default now())`;
      for (const [id, tag] of ["0000_init", "0001_timescale", "0002_chainlink"].entries()) {
        for (const s of statements(tag)) await ix.sql.unsafe(s);
        await ix.sql`insert into closari_migrations (id, tag) values (${id}, ${tag})`;
      }
      // The rights as version 3 gave them.
      await ix.sql.unsafe(`grant usage on schema public to closari_api;
        grant select on all tables in schema public to closari_api;
        grant insert, update on alerts, service_state to closari_api`);
      const watch = { scanned: 77, caughtUp: true, executed: true, proposals: [] };
      await ix.sql`insert into service_state (key, value) values
        ('indexer.timelock', ${JSON.stringify(watch)}::text::jsonb), ('launchDate', '"2026-12-28"'::jsonb)`;
      await api.sql`insert into service_state (key, value) values
        ('relay.paused', 'true'::jsonb), ('relay.reverts', '3'::jsonb), ('usdg.mode', '{"mode":"permit2"}'::jsonb)`;
      for (const [h, key, source] of [
        [ix, "timelockProposed:1", "monitor"],
        [ix, "noAssets", "indexer"],
        [api, "relayAutoPaused:lowBalance", "api"],
      ] as const)
        await h.sql`insert into alerts (key, code, severity, source, msg, detail, first_seen, last_seen, count)
          values (${key}, 'c', 'warn', ${source}, 'm', '{"a":1}'::jsonb, now(), now(), 4)`;

      expect(await migrate(ix.sql)).toBe(SCHEMA_VERSION);

      const rows = async (table: string, value: string) =>
        (await d.sql.unsafe(`select key, ${value} as v from ${table} order by key`)).map((r) => [
          r.key,
          r.v,
        ]);
      // The count of reverted relays is gone: they are counted for each account from its own relays.
      expect(await rows("api_state", "value")).toEqual([
        ["relay.paused", true],
        ["usdg.mode", { mode: "permit2" }],
      ]);
      expect(await rows("service_state", "value")).toEqual([
        ["indexer.timelock", watch],
        ["launchDate", "2026-12-28"],
      ]);
      expect(await rows("api_alerts", "count")).toEqual([["relayAutoPaused:lowBalance", 4]]);
      expect(await rows("alerts", "count")).toEqual([
        ["noAssets", 4],
        ["timelockProposed:1", 4],
      ]);
      for (const table of ["service_state", "alerts"])
        expect(await api.sql.unsafe(`update ${table} set key = key`).catch(String)).toContain(
          "permission denied",
        );
      await api.sql`update api_state set value = 'false' where key = 'relay.paused'`;
    } finally {
      await ix.close();
      await api.close();
      await d.drop();
    }
  });
});
