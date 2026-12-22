import postgres from "postgres";
import { type Db, openDb, type Sql } from "./client.ts";
import { migrate, SCHEMA_VERSION, schemaVersion } from "./migrate.ts";

export const TEST_PG = process.env.TEST_DATABASE_URL;
let warned = false;

/** True (and a one-time message) when Postgres-backed tests must skip. Throws where REQUIRE_DB is set (CI's services
 *  job): there a skipped suite would hide a broken setup. */
export function noPg(): boolean {
  if (TEST_PG) return false;
  if (process.env.REQUIRE_DB) throw new Error("REQUIRE_DB is set, but TEST_DATABASE_URL is not");
  if (!warned) {
    warned = true;
    console.warn("TEST_DATABASE_URL is not set: Postgres-backed tests are skipped");
  }
  return true;
}

export type TestDb = { url: string; sql: Sql; db: Db; drop(): Promise<void> };

/** The restore drill (infra/backup/drill.sh) names a script here that fills the database given to it from a backup: the tests
 *  then run on restored databases instead of migrated ones. */
const RESTORE = process.env.TEST_RESTORE;
async function restore(script: string, name: string, sql: Sql): Promise<void> {
  const p = Bun.spawn(["bash", script, name], { stdout: "ignore", stderr: "pipe" });
  const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`the restore into ${name} failed: ${err}`);
  const v = await schemaVersion(sql);
  if (v !== SCHEMA_VERSION) throw new Error(`the restored database has schema version ${v}`);
}

/** A new database with TimescaleDB, migrated unless `migrate: false`; `drop()` removes it. */
export async function freshDatabase(opts: { migrate?: boolean } = {}): Promise<TestDb> {
  if (!TEST_PG) throw new Error("TEST_DATABASE_URL is not set");
  const admin = postgres(TEST_PG, { max: 1, onnotice: () => {} });
  const name = `closari_t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  await admin.unsafe(`create database ${name}`);
  const u = new URL(TEST_PG);
  u.pathname = `/${name}`;
  const url = u.toString();
  const h = openDb(url, { max: 6, app: "closari-test" });
  const drop = async () => {
    await h.close().catch(() => {});
    await admin.unsafe(`drop database if exists ${name} with (force)`).catch(() => {});
    await admin.end({ timeout: 5 }).catch(() => {});
  };
  try {
    await h.sql`create extension if not exists timescaledb`;
    if (opts.migrate !== false) await (RESTORE ? restore(RESTORE, name, h.sql) : migrate(h.sql));
  } catch (e) {
    await drop();
    throw e;
  }
  return { url, sql: h.sql, db: h.db, drop };
}

/** Drops test databases (`closari_t_*`) left behind by crashed runs, when older than `maxAgeMs` (default 1 h);
 *  the creation time is in the name. Returns the names dropped. */
export async function cleanupTestDatabases(maxAgeMs = 3_600_000): Promise<string[]> {
  if (!TEST_PG) throw new Error("TEST_DATABASE_URL is not set");
  const admin = postgres(TEST_PG, { max: 1, onnotice: () => {} });
  const dropped: string[] = [];
  try {
    const rows = await admin<
      { datname: string }[]
    >`select datname from pg_database where datname like 'closari\\_t\\_%'`;
    for (const { datname } of rows) {
      const created = Number.parseInt(datname.split("_")[2] ?? "", 36);
      if (!Number.isFinite(created) || Date.now() - created < maxAgeMs) continue;
      await admin.unsafe(`drop database if exists ${datname} with (force)`);
      dropped.push(datname);
    }
  } finally {
    await admin.end({ timeout: 5 });
  }
  return dropped;
}

/**
 * A database laid out as production lays it out (`infra/shared-host/deploy.sh` and `infra/postgres-init/10-roles.sh`;
 * keep the three in step): the superuser creates the timescaledb extension, then hands the database and its public
 * schema to `closari_indexer`, which migrates it. Both service roles can log in (the test server trusts local
 * connections, so no password). Not migrated: `urlAs("closari_indexer")` is the indexer's URL.
 */
export async function ownedDatabase(): Promise<TestDb & { urlAs(role: string): string }> {
  if (!TEST_PG) throw new Error("TEST_DATABASE_URL is not set");
  await ensureRoles();
  const admin = postgres(TEST_PG, { max: 1, onnotice: () => {} });
  try {
    for (const r of ["closari_indexer", "closari_api"]) await admin.unsafe(`alter role ${r} login`);
  } finally {
    await admin.end({ timeout: 5 });
  }
  const t = await freshDatabase({ migrate: false }); // the extension is created here, by the superuser
  try {
    const name = new URL(t.url).pathname.slice(1);
    await t.sql.unsafe(`alter database ${name} owner to closari_indexer`);
    await t.sql.unsafe("alter schema public owner to closari_indexer");
  } catch (e) {
    await t.drop();
    throw e;
  }
  const urlAs = (role: string) => {
    const u = new URL(t.url);
    u.username = role;
    u.password = "";
    return u.toString();
  };
  return { ...t, urlAs };
}

/** The two service roles (cluster-wide, NOLOGIN in tests unless `ownedDatabase` gave them LOGIN). */
export async function ensureRoles(): Promise<void> {
  if (!TEST_PG) throw new Error("TEST_DATABASE_URL is not set");
  const admin = postgres(TEST_PG, { max: 1, onnotice: () => {} });
  for (const r of ["closari_indexer", "closari_api"])
    await admin.unsafe(
      `do $$ begin if not exists (select 1 from pg_roles where rolname = '${r}') then create role ${r} nologin; end if; end $$`,
    );
  await admin.end({ timeout: 5 });
}
