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
  const asApi = (q: string) =>
    t.sql.begin(async (tx) => {
      await tx`set local role closari_api`;
      return tx.unsafe(q);
    });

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
});
