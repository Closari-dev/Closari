import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { migrate, openDb, refreshPrice1m, type Sql } from "../src/index.ts";
import { ensureRoles, freshDatabase, noPg, ownedDatabase, type TestDb } from "../src/testing.ts";

/** How one layout runs a statement as a role, creates a table as the owner, and migrates again. */
type Layout = {
  as(role: string, q: string): Promise<unknown>;
  createAsOwner(q: string): Promise<unknown>;
  migrateAgain(): Promise<number>;
};

const relay =
  "insert into relays (intent_id, account, market, mode, utc_day, status) values ('\\x02', '\\x03', '\\x04', 'permit', '2026-12-20', 'sent')";
const alertIn = (table: string) =>
  `insert into ${table} (key, code, severity, source, msg, detail, first_seen, last_seen, count) values ('k', 'c', 'warn', 'api', 'm', '{}', now(), now(), 1)`;

/** The role-access assertions (D48), the same for every layout. */
function roleAssertions(layout: () => Layout): void {
  const asApi = (q: string) => layout().as("closari_api", q);
  const asIndexer = (q: string) => layout().as("closari_indexer", q);

  test("the API role reads chain tables and the aggregate", async () => {
    await asApi("select count(*) from trades");
    await asApi("select count(*) from price_1m");
  });
  test("the API role writes its own tables, its state and its alerts", async () => {
    await asApi("insert into api_keys (key_hash, key_prefix) values ('\\x01', 'cls_abcd')");
    await asApi("insert into api_state (key, value) values ('relay.paused', 'false')");
    await asApi("update api_state set value = 'true' where key = 'relay.paused'");
    await asApi(alertIn("api_alerts"));
    await asApi("update api_alerts set resolved_at = now() where key = 'k'");
  });
  // Whoever breaks into the public API must not be able to silence the monitor, whose memory is
  // service_state and whose voice is alerts. A right to write is also one to lock the table, and that stops it as well.
  test("the API role reads the indexer's state and alerts, and cannot write, resolve, empty or lock them", async () => {
    for (const q of [
      "insert into service_state (key, value) values ('indexer.timelock', '{\"scanned\": 1000000000000000}') on conflict (key) do update set value = excluded.value",
      "update service_state set value = '0'",
      "delete from service_state",
      "truncate service_state",
      "do $$ begin lock table service_state in access exclusive mode; end $$",
      "do $$ begin lock table service_state in row exclusive mode; end $$",
      alertIn("alerts"),
      "update alerts set resolved_at = now()",
      "delete from alerts",
      "truncate alerts",
      "do $$ begin lock table alerts in access exclusive mode; end $$",
      "select * from alerts for update",
    ])
      await expect(asApi(q)).rejects.toThrow(/permission denied/);
    await asApi("select * from service_state");
    await asApi("select * from alerts");
  });
  test("the indexer writes the shared state and alerts, not the API's", async () => {
    await asIndexer("insert into service_state (key, value) values ('indexer.x', '1')");
    await asIndexer(alertIn("alerts"));
    for (const q of ["delete from api_state", "update api_alerts set count = 2"])
      await expect(asIndexer(q)).rejects.toThrow(/permission denied/);
  });
  test("the API role cannot write chain tables", async () => {
    await expect(asApi("delete from markets")).rejects.toThrow(/permission denied/);
    await expect(asApi("insert into block_hashes values (1, '\\x01', now())")).rejects.toThrow(
      /permission denied/,
    );
  });
  test("the API role can use its own sequence (relays)", async () => {
    await asApi(relay);
  });
  test("the API role cannot write closari_migrations, and has no other sequence", async () => {
    await expect(asApi("delete from closari_migrations")).rejects.toThrow(/permission denied/);
    // pyth_updates_id_seq was the other sequence; a sequence the owner creates now stands in for it.
    await layout().createAsOwner("create sequence if not exists roles_probe_seq");
    await expect(asApi("select nextval('roles_probe_seq')")).rejects.toThrow(/permission denied/);
  });
  test("the indexer writes chain tables but not the API-owned tables", async () => {
    await asIndexer("insert into block_hashes values (1, '\\x01', now())");
    await asIndexer("select count(*) from api_keys");
    for (const q of [
      "insert into api_keys (key_hash, key_prefix) values ('\\x05', 'cls_abcd')",
      "update api_key_links set account = account",
      "delete from trade_intents",
      "truncate relays",
    ])
      await expect(asIndexer(q)).rejects.toThrow(/permission denied/);
    await expect(asIndexer("select nextval('relays_id_seq')")).rejects.toThrow(/permission denied/);
  });
  test("grants are reapplied by migrate() and cover tables created later", async () => {
    await layout().createAsOwner("create table later_table (x int)");
    await asApi("select * from later_table");
    await asIndexer("insert into later_table values (1)");
    expect(await layout().migrateAgain()).toBeGreaterThan(0);
    await expect(asApi("insert into later_table values (1)")).rejects.toThrow(/permission denied/);
  });
}

describe.skipIf(noPg())("roles (D48), migrated by the superuser", () => {
  let t: TestDb;
  beforeAll(async () => {
    await ensureRoles();
    t = await freshDatabase({ migrate: false });
    await migrate(t.sql);
  });
  afterAll(async () => {
    await t?.drop();
  });
  roleAssertions(() => ({
    as: (role, q) =>
      t.sql.begin(async (tx) => {
        await tx.unsafe(`set local role ${role}`);
        return tx.unsafe(q);
      }),
    createAsOwner: (q) => t.sql.unsafe(q),
    migrateAgain: () => migrate(t.sql),
  }));
});

describe.skipIf(noPg())(
  "roles (D48), as production: closari_indexer owns the database and migrates it",
  () => {
    let t: TestDb & { urlAs(role: string): string };
    const conns: Record<string, { sql: Sql; close(): Promise<void> }> = {};
    const conn = (role: string) => {
      conns[role] ??= openDb(t.urlAs(role), { max: 1, app: `closari-test-${role}` });
      return conns[role].sql;
    };
    beforeAll(async () => {
      t = await ownedDatabase();
      expect(await migrate(conn("closari_indexer"))).toBeGreaterThan(0);
    });
    afterAll(async () => {
      for (const c of Object.values(conns)) await c.close().catch(() => {});
      await t?.drop();
    });

    test("the indexer owns every table it created; the Timescale objects are in place", async () => {
      const [who] = await conn("closari_indexer")<{ u: string; superuser: boolean }[]>`
        select current_user as u, rolsuper as superuser from pg_roles where rolname = current_user`;
      expect(who).toEqual({ u: "closari_indexer", superuser: false });
      const owners = await t.sql<{ owner: string }[]>`
        select distinct tableowner as owner from pg_tables where schemaname = 'public'`;
      expect(owners.map((o) => o.owner)).toEqual(["closari_indexer"]);
      const hts = await t.sql<{ name: string; compressed: boolean }[]>`
        select hypertable_name as name, compression_enabled as compressed
        from timescaledb_information.hypertables where hypertable_schema = 'public' order by 1`;
      expect([...hts]).toEqual([
        { name: "pool_snapshots", compressed: true },
        { name: "price_points", compressed: true },
        { name: "trades", compressed: true },
      ]);
      const jobs = await t.sql<{ proc: string; owner: string }[]>`
        select proc_name as proc, owner::text as owner from timescaledb_information.jobs
        where hypertable_schema = 'public' or hypertable_name like '_materialized%' order by 1`;
      expect(jobs.map((j) => j.proc).sort()).toEqual([
        "policy_compression",
        "policy_compression",
        "policy_compression",
        "policy_refresh_continuous_aggregate",
      ]);
      for (const j of jobs) expect(j.owner).toBe("closari_indexer");
    });

    test("the indexer can refresh the aggregate it owns", async () => {
      // As the indexer does it. The policy's opening run comes right after the migration and may still be going.
      const done = await refreshPrice1m(conn("closari_indexer"), null, {
        attempts: 30,
        backoffMs: 100,
      });
      expect(done).toBe(true);
    }, 60_000);

    // Awaited inside: a postgres.js query runs only when awaited, and `expect().rejects` does not await it.
    roleAssertions(() => ({
      as: async (role, q) => await conn(role).unsafe(q),
      createAsOwner: async (q) => await conn("closari_indexer").unsafe(q),
      migrateAgain: () => migrate(conn("closari_indexer")),
    }));
  },
);
