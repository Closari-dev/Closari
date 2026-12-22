import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import postgres from "postgres";
import { cleanupTestDatabases, freshDatabase, noPg, TEST_PG } from "../src/testing.ts";

describe("noPg without TEST_DATABASE_URL", () => {
  const run = (env: Record<string, string>) => {
    const { TEST_DATABASE_URL: _url, REQUIRE_DB: _require, ...rest } = process.env;
    const code = 'import { noPg } from "./src/testing.ts"; console.log(noPg());';
    const p = Bun.spawnSync([process.execPath, "-e", code], {
      cwd: join(import.meta.dir, ".."),
      env: { ...rest, ...env },
    });
    return { exit: p.exitCode, out: p.stdout.toString().trim(), err: p.stderr.toString() };
  };

  test("skips on a developer's machine", () => {
    expect(run({})).toMatchObject({ exit: 0, out: "true" });
  }, 30_000);

  test("fails where REQUIRE_DB is set: a skipped suite would look like a pass", () => {
    const r = run({ REQUIRE_DB: "1" });
    expect(r.exit).not.toBe(0);
    expect(r.err).toContain("REQUIRE_DB is set, but TEST_DATABASE_URL is not");
    const url = "postgres://postgres@127.0.0.1:1/postgres";
    expect(run({ REQUIRE_DB: "1", TEST_DATABASE_URL: url })).toMatchObject({
      exit: 0,
      out: "false",
    });
  }, 30_000);
});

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
