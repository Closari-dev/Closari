// The restore drill: backs up a filled database with backup.sh, decrypts it, puts it back with restore.sh, and compares every
// table. Runs where TEST_PG_CONTAINER names the container of TEST_DATABASE_URL.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  API_STATE_TABLES,
  API_TABLES,
  CHAIN_TABLES,
  checkDatabase,
  migrate,
  openDb,
  refreshPrice1m,
  SCHEMA_VERSION,
  type Sql,
} from "@closari/db";
import { noPg, ownedDatabase } from "@closari/db/testing";
import { SelfCheck } from "@closari/service";
import { seedScenario } from "../../../../apps/indexer/test/support/index.ts";

const CONTAINER = process.env.TEST_PG_CONTAINER;
if (process.env.REQUIRE_DB && !CONTAINER)
  throw new Error("REQUIRE_DB is set, but TEST_PG_CONTAINER is not");
const HERE = join(import.meta.dir, "..", "..");
const dir = mkdtempSync(join(tmpdir(), "closari-drill-"));
const unix = (p: string) => p.replaceAll("\\", "/");

/** On a developer's Windows machine these programs are missing: stand-ins that copy. In CI the real ones must be there. */
const STAND_INS: Record<string, string> = {
  flock: "#!/bin/sh\nexit 0\n",
  age: `#!/usr/bin/env bash
if [ "$1" = -d ]; then tail -n +2 "\${!#}"; else echo age-encryption.org/v1; cat; fi
`,
  rsync: `#!/usr/bin/env bash
to=\${!#}
case " $* " in
  *" --list-only "*) for f in "$to"*; do printf -- '-rw------- %s 2026/01/01 00:00:00 %s\\n' "$(stat -c %s "$f")" "$(basename "$f")"; done ;;
  *) cp "\${@: -2:1}" "$to" ;;
esac
`,
};

async function run(args: string[], env: Record<string, string> = {}) {
  const p = Bun.spawn(["bash", ...args], {
    env: {
      ...process.env,
      PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}`,
      MSYS_NO_PATHCONV: "1",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { out, err, code };
}

/** What a table holds, in a form that two databases can be compared by. */
async function contents(sql: Sql, tables: readonly string[]): Promise<Record<string, string>> {
  const all: Record<string, string> = {};
  for (const t of tables) {
    const [r] = await sql.unsafe(
      `select count(*)::int as n, md5(coalesce(string_agg(x::text, '|' order by x::text), '')) as h from ${t} x`,
    );
    all[t] = `${r?.n} rows ${r?.h}`;
  }
  return all;
}
const EVERYTHING = [
  ...CHAIN_TABLES,
  ...API_TABLES,
  "alerts",
  "service_state",
  ...API_STATE_TABLES,
  "closari_migrations",
  "price_1m",
];

describe.skipIf(noPg() || !CONTAINER)("the restore drill", () => {
  type Owned = Awaited<ReturnType<typeof ownedDatabase>>;
  const dbs: Owned[] = [];
  let source: Owned;
  let before: Record<string, string>;
  let key = "";

  const nameOf = (t: Owned) => new URL(t.url).pathname.slice(1);
  const owned = async (migrated: boolean) => {
    const t = await ownedDatabase();
    dbs.push(t);
    if (migrated) {
      const h = openDb(t.urlAs("closari_indexer"), { max: 1 });
      await migrate(h.sql);
      await h.close();
    }
    return t;
  };
  const backup = async (kind: string) => {
    const r = await run([unix(join(HERE, "backup.sh")), kind], {
      BACKUP_DIR: unix(join(dir, "here")),
      BACKUP_STATE: unix(join(dir, "state")),
      BACKUP_TARGET: unix(join(dir, "there")),
      BACKUP_DRILL: "true",
      BACKUP_AGE_RECIPIENT: /age1\w+/.exec(readFileSync(key, "utf8"))?.[0] ?? "",
      BACKUP_CONTAINER: CONTAINER ?? "",
      BACKUP_DATABASE: nameOf(source),
    });
    expect([r.err.replace(/^pg_dump: .*\n?/gm, ""), r.code]).toEqual(["", 0]);
    const name = readdirSync(join(dir, "there")).find((f) => f.startsWith(`closari-${kind}-`));
    return unix(join(dir, "there", name ?? "none"));
  };
  const restore = (kind: string, file: string, t: Owned) =>
    run([
      "-c",
      'set -o pipefail; age -d -i "$1" "$2" | bash "$3" "$4" "$5" "$6"',
      "drill",
      unix(key),
      file,
      unix(join(HERE, "restore.sh")),
      kind,
      CONTAINER ?? "",
      nameOf(t),
    ]);

  beforeAll(async () => {
    for (const d of ["bin", "there"]) mkdirSync(join(dir, d));
    key = join(dir, "backup.key");
    for (const [name, script] of Object.entries(STAND_INS)) {
      if (Bun.which(name)) continue;
      if (process.env.REQUIRE_DB) throw new Error(`the drill needs ${name}`);
      writeFileSync(join(dir, "bin", name), script);
      chmodSync(join(dir, "bin", name), 0o755);
    }
    if (Bun.which("age-keygen"))
      expect(await Bun.spawn(["age-keygen", "-o", key], { stderr: "ignore" }).exited).toBe(0);
    else writeFileSync(key, "# public key: age1standin\n");

    source = await owned(true);
    await seedScenario(source);
    await refreshPrice1m(source.sql);
    const api = openDb(source.urlAs("closari_api"), { max: 1 });
    await api.sql.unsafe(`
      insert into api_keys (key_hash, key_prefix, last_used_day) values ('\\x01', 'cls_abcd', '2026-12-22');
      insert into relays (intent_id, account, market, mode, utc_day, status)
        select decode(lpad(i::text, 2, '0'), 'hex'), '\\x03', '\\x04', 'permit', '2026-12-20', 'sent' from generate_series(1, 7) i;
      insert into api_state (key, value) values ('relay.paused', 'true');`);
    await api.close();
    before = await contents(source.sql, EVERYTHING);
  }, 120_000);
  afterAll(async () => {
    for (const t of dbs) await t.drop();
    rmSync(dir, { recursive: true, force: true });
  });

  test("weekly: the whole database comes back the same, and the services can work on it", async () => {
    expect(before.trades).not.toStartWith("0 rows");
    expect(before.price_1m).not.toStartWith("0 rows");
    const file = await backup("weekly");
    expect(readFileSync(file).subarray(0, 21).toString()).toBe("age-encryption.org/v1");
    const t = await owned(false);
    const r = await restore("weekly", file, t);
    expect([r.err, r.code]).toEqual(["", 0]);
    expect(await contents(t.sql, EVERYTHING)).toEqual(before);

    for (const service of ["indexer", "api"] as const) {
      const lines: string[] = [];
      const check = new SelfCheck(service, (l) => lines.push(l));
      await checkDatabase(check, { url: t.urlAs(`closari_${service}`), service });
      expect(lines.filter((l) => l.startsWith("  MISSING"))).toEqual([]);
    }
    const ix = openDb(t.urlAs("closari_indexer"), { max: 1 });
    expect(await migrate(ix.sql)).toBe(SCHEMA_VERSION);
    const [h] = await ix.sql`select count(*)::int as n from timescaledb_information.hypertables
      where hypertable_schema = 'public'`;
    expect(h?.n).toBe(3);
    // Timescale works on its tables again: a new row, and the aggregate over it.
    await ix.sql`insert into price_points select * from (select * from price_points limit 1) p
      on conflict do nothing`;
    await refreshPrice1m(ix.sql);
    await ix.close();
    // Not into a database that has tables.
    const again = await restore("weekly", file, t);
    expect([again.code, again.err.trim()]).toEqual([1, `STOP: ${nameOf(t)} has tables already`]);
  }, 180_000);

  test("nightly: the API's tables come back into a freshly migrated database, and nothing else", async () => {
    const file = await backup("nightly");
    const t = await owned(true);
    const empty = await contents(t.sql, CHAIN_TABLES);
    const r = await restore("nightly", file, t);
    expect([r.err, r.code]).toEqual(["", 0]);
    const now = await contents(t.sql, [...API_TABLES, ...CHAIN_TABLES]);
    for (const x of API_TABLES) expect([x, now[x]]).toEqual([x, before[x]]);
    for (const x of CHAIN_TABLES) expect([x, now[x]]).toEqual([x, empty[x]]);
    // The next relay does not take a number that is used.
    const api = openDb(t.urlAs("closari_api"), { max: 1 });
    const [next] =
      await api.sql`insert into relays (intent_id, account, market, mode, utc_day, status)
      values ('\\x99', '\\x03', '\\x04', 'permit', '2026-12-20', 'sent') returning id::int`;
    expect(next?.id).toBeGreaterThan(7);
    await api.close();
    const again = await restore("nightly", file, t);
    expect(again.code).toBe(1);
    expect(again.err).toContain("is not empty");
  }, 180_000);

  test("a file that was cut short is not taken for a backup", async () => {
    const name = readdirSync(join(dir, "there")).find((f) => f.startsWith("closari-weekly-")) ?? "";
    const whole = readFileSync(join(dir, "there", name));
    const cut = join(dir, "cut.dump.age");
    writeFileSync(cut, whole.subarray(0, Math.floor(whole.length * 0.6)));
    const t = await owned(false);
    expect((await restore("weekly", unix(cut), t)).code).not.toBe(0);
  }, 60_000);
});
