import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { API_TABLES } from "../src/index.ts";
import { freshDatabase, noPg, type TestDb } from "../src/testing.ts";

const grants = readFileSync(join(import.meta.dir, "..", "drizzle", "grants.sql"), "utf8");
const list = (m: RegExpMatchArray | null) =>
  (m?.[1] ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .sort();

describe("grants.sql API-table lists", () => {
  const sorted = [...API_TABLES].sort();
  test("the API's write grant names exactly API_TABLES", () => {
    const m = grants.match(/GRANT INSERT, UPDATE, DELETE ON ([^;]+?) TO closari_api;/);
    expect(list(m)).toEqual(sorted);
  });
  test("the indexer's revoke names exactly API_TABLES", () => {
    const m = grants.match(
      /REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ([^;]+?) FROM closari_indexer;/,
    );
    expect(list(m)).toEqual(sorted);
  });
});

describe.skipIf(noPg())("grants.sql sequences", () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.drop();
  });
  test("the sequences granted to the API and revoked from the indexer are exactly those owned by API_TABLES", async () => {
    const rows = await t.sql<{ seq: string }[]>`
      select s.relname as seq
      from pg_class s
      join pg_depend d on d.objid = s.oid and d.deptype in ('a', 'i')
      join pg_class tb on tb.oid = d.refobjid
      where s.relkind = 'S' and tb.relname = any(${[...API_TABLES]}::text[])`;
    const owned = rows.map((r) => r.seq).sort();
    expect(owned.length).toBeGreaterThan(0);
    const granted = list(grants.match(/GRANT USAGE, SELECT ON SEQUENCE ([^;]+?) TO closari_api;/));
    const revoked = list(
      grants.match(/REVOKE USAGE, UPDATE ON SEQUENCE ([^;]+?) FROM closari_indexer;/),
    );
    expect(granted).toEqual(owned);
    expect(revoked).toEqual(owned);
  });
});
