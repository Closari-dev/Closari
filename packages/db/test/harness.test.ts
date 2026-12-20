import { describe, expect, test } from "bun:test";
import postgres from "postgres";
import { cleanupTestDatabases, freshDatabase, noPg, TEST_PG } from "../src/testing.ts";

describe.skipIf(noPg())("test harness (M-5)", () => {
  test("cleanupTestDatabases drops old leftovers and spares fresh ones", async () => {
    const admin = postgres(TEST_PG as string, { max: 1, onnotice: () => {} });
    const fresh = await freshDatabase({ migrate: false });
    try {
      await admin.unsafe("create database closari_t_0_leftover");
      const dropped = await cleanupTestDatabases();
      expect(dropped).toContain("closari_t_0_leftover");
      const rows = await admin<
        { datname: string }[]
      >`select datname from pg_database where datname like 'closari\\_t\\_%'`;
      expect(rows.map((r) => r.datname)).toContain(new URL(fresh.url).pathname.slice(1));
      expect(rows.map((r) => r.datname)).not.toContain("closari_t_0_leftover");
    } finally {
      await fresh.drop();
      await admin.end({ timeout: 5 });
    }
  });
});
