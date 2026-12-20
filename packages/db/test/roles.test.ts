import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { migrate } from "../src/index.ts";
import { ensureRoles, freshDatabase, noPg, type TestDb } from "../src/testing.ts";

describe.skipIf(noPg())("roles (D48)", () => {
  let t: TestDb;
  beforeAll(async () => {
    await ensureRoles();
    t = await freshDatabase({ migrate: false });
    await migrate(t.sql);
  });
  afterAll(async () => {
    await t?.drop();
  });
  const as = (role: string, q: string) =>
    t.sql.begin(async (tx) => {
      await tx.unsafe(`set local role ${role}`);
      return tx.unsafe(q);
    });
  const asApi = (q: string) => as("closari_api", q);
  const asIndexer = (q: string) => as("closari_indexer", q);
  const relay =
    "insert into relays (intent_id, account, market, mode, utc_day, status) values ('\\x02', '\\x03', '\\x04', 'permit', '2026-12-20', 'sent')";
  const alert =
    "insert into alerts (key, code, severity, source, msg, detail, first_seen, last_seen, count) values ('k', 'c', 'warn', 'api', 'm', '{}', now(), now(), 1)";

  test("the API role reads chain tables and the aggregate", async () => {
    await asApi("select count(*) from trades");
    await asApi("select count(*) from price_1m");
  });
  test("the API role writes its own tables, alerts and service_state", async () => {
    await asApi("insert into api_keys (key_hash, key_prefix) values ('\\x01', 'cls_abcd')");
    await asApi("insert into service_state (key, value) values ('relay.paused', 'false')");
  });
  test("the API role cannot write chain tables", async () => {
    await expect(asApi("delete from markets")).rejects.toThrow(/permission denied/);
    await expect(asApi("insert into block_hashes values (1, '\\x01', now())")).rejects.toThrow(
      /permission denied/,
    );
  });

  test("the API role can insert into alerts, and use its own sequence (relays)", async () => {
    await asApi(alert);
    await asApi(relay);
  });
  test("the API role cannot write closari_migrations, and has no other sequence", async () => {
    await expect(asApi("delete from closari_migrations")).rejects.toThrow(/permission denied/);
    await expect(asApi("select nextval('pyth_updates_id_seq')")).rejects.toThrow(
      /permission denied/,
    );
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
    await t.sql.unsafe("create table later_table (x int)");
    await asApi("select * from later_table");
    await asIndexer("insert into later_table values (1)");
    await migrate(t.sql);
    await expect(asApi("insert into later_table values (1)")).rejects.toThrow(/permission denied/);
  });
});
