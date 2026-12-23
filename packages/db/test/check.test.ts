import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { runCheck } from "@closari/service";
import { checkDatabase, migrate, openDb } from "../src/index.ts";
import { noPg, ownedDatabase } from "../src/testing.ts";

describe.skipIf(noPg())("checkDatabase", () => {
  let t: Awaited<ReturnType<typeof ownedDatabase>>;
  const FACTORY = `0x${"0F".repeat(20)}` as const;
  const deployment = { chainId: 4663, factory: FACTORY, startBlock: 900n };
  const run = async (o: Partial<Parameters<typeof checkDatabase>[1]> = {}) => {
    const lines: string[] = [];
    const service = o.service ?? "indexer";
    const url = o.url ?? t.urlAs(`closari_${service}`);
    const code = await runCheck("db", (c) => checkDatabase(c, { url, service, deployment, ...o }), {
      write: (l) => lines.push(l),
    });
    return { code, missing: lines.filter((l) => l.startsWith("  MISSING")), lines };
  };
  const both = ["indexer", "api"] as const;

  beforeAll(async () => {
    t = await ownedDatabase();
  });
  afterAll(async () => {
    await t?.drop();
  });

  test("a database without the schema: the migrations are named, and none is run", async () => {
    for (const service of both)
      expect((await run({ service })).missing).toEqual([
        "  MISSING  the database's schema: it is version 0, this build's is 4; run the migrations",
      ]);
    const [r] = await t.sql`select count(*)::int as n from pg_tables where schemaname = 'public'`;
    expect(r?.n).toBe(0);
  });

  test("laid out as in production, both services pass", async () => {
    const h = openDb(t.urlAs("closari_indexer"), { max: 1 });
    await migrate(h.sql);
    await h.close();
    for (const service of both) {
      const r = await run({ service });
      expect([r.missing, r.code]).toEqual([[], 0]);
      expect(r.lines[0]).toBe(`  ok       DATABASE_URL (user closari_${service})`);
      expect(r.lines.join()).toContain("(none yet)");
    }
  });

  test("the other service's user, a superuser, a right too few", async () => {
    expect((await run({ url: t.urlAs("closari_api") })).missing[0]).toContain(
      "it lacks DELETE on alerts, INSERT on alerts, UPDATE on alerts and ",
    );
    expect((await run({ service: "api", url: t.urlAs("closari_indexer") })).missing[0]).toContain(
      "it lacks DELETE on api_key_links",
    );
    expect((await run({ url: t.url })).missing[0]).toContain("it names a superuser");
    await t.sql`revoke select on trades from closari_api`;
    expect((await run({ service: "api" })).missing).toEqual([
      "  MISSING  the user's rights on the tables: it lacks SELECT on trades",
    ]);
    await t.sql`grant select, insert on trades to closari_api`;
    expect((await run({ service: "api" })).missing).toEqual([
      "  MISSING  the user's rights on the tables: it must not have INSERT on trades",
    ]);
    await t.sql`revoke insert on trades from closari_api`;
    // What the API had until version 3, and what would let it silence the monitor.
    await t.sql`grant update on service_state to closari_api`;
    expect((await run({ service: "api" })).missing).toEqual([
      "  MISSING  the user's rights on the tables: it must not have UPDATE on service_state",
    ]);
    await t.sql`revoke update on service_state from closari_api`;
    expect((await run({ service: "api" })).code).toBe(0);
  });

  test("another deployment's database", async () => {
    await t.sql`insert into indexer_meta (id, chain_id, factory, start_block, schema_version, contracts)
      values (1, 31337, ${Buffer.from("0e".repeat(20), "hex")}::bytea, 7, 3, '{}')`;
    expect((await run()).missing[0]).toEndWith(
      `it is of chain 31337, not 4663; it is of factory 0x${"0e".repeat(20)}; it starts at block 7, not 900`,
    );
    await t.sql`update indexer_meta set chain_id = 4663, start_block = 900,
      factory = ${Buffer.from("0f".repeat(20), "hex")}::bytea`;
    for (const service of both) expect((await run({ service })).code).toBe(0);
  });

  test("no server, and a wrong password: the code is named, the URL is not", async () => {
    const u = new URL(t.urlAs("closari_api"));
    u.password = "Wr0ngS3cret";
    u.port = "1";
    const r = await run({ service: "api", url: u.toString() });
    expect(r.missing[0]).toContain("ECONNREFUSED");
    expect(r.lines.join()).not.toContain("Wr0ng");
  });

  test("Postgres itself refuses a write over a read-only connection", async () => {
    const h = openDb(t.urlAs("closari_indexer"), { max: 1, readOnly: true });
    const e = await h.sql`insert into service_state (key, value) values ('x', '1')`.catch((x) => x);
    expect(e.code).toBe("25006");
    await h.close();
  });
});
