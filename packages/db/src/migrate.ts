import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ReservedSql } from "postgres";
import type { Sql } from "./client.ts";

export const SCHEMA_VERSION = 3;
export const MIGRATE_LOCK = 73_516_001;
const DIR = join(import.meta.dir, "..", "drizzle");
const ROLES = ["closari_indexer", "closari_api"];

type Entry = { idx: number; tag: string };

export function journal(): Entry[] {
  const j = JSON.parse(readFileSync(join(DIR, "meta", "_journal.json"), "utf8")) as {
    entries: Entry[];
  };
  return [...j.entries].sort((a, b) => a.idx - b.idx);
}

export function statements(tag: string): string[] {
  return readFileSync(join(DIR, `${tag}.sql`), "utf8")
    .split("--> statement-breakpoint")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^(--[^\n]*\n?)+$/.test(s));
}

/** Applies pending migrations (spec D49): one reserved connection, a session advisory lock so two starting
 *  services never race (waits up to `lockTimeoutMs`, default 120 s), one transaction per migration, then the
 *  idempotent role grants (`drizzle/grants.sql`). Recorded migrations must match the journal. Returns the
 *  schema version. */
export async function migrate(sql: Sql, opts: { lockTimeoutMs?: number } = {}): Promise<number> {
  const conn = await sql.reserve();
  let locked = false;
  try {
    const deadline = Date.now() + (opts.lockTimeoutMs ?? 120_000);
    while (!locked) {
      const [r] = await conn<{ ok: boolean }[]>`select pg_try_advisory_lock(${MIGRATE_LOCK}) as ok`;
      locked = r?.ok === true;
      if (locked) break;
      if (Date.now() >= deadline)
        throw new Error("migrate: timed out waiting for the migration lock");
      await Bun.sleep(100);
    }
    await conn`create table if not exists closari_migrations (
      id integer primary key, tag text not null, applied_at timestamptz not null default now())`;
    const entries = journal();
    const done = new Map(
      (await conn<{ id: number; tag: string }[]>`select id, tag from closari_migrations`).map(
        (r) => [r.id, r.tag],
      ),
    );
    for (const [id, tag] of done) {
      const e = entries.find((x) => x.idx === id);
      if (!e)
        throw new Error(
          `migrate: the database has migration ${id} (${tag}) that this build does not know`,
        );
      if (e.tag !== tag)
        throw new Error(
          `migrate: migration ${id} is recorded as ${tag} but the journal has ${e.tag}`,
        );
    }
    for (const m of entries) {
      if (done.has(m.idx)) continue;
      await conn`begin`;
      try {
        for (const s of statements(m.tag)) await conn.unsafe(s);
        await conn`insert into closari_migrations (id, tag) values (${m.idx}, ${m.tag})`;
        await conn`commit`;
      } catch (e) {
        await conn`rollback`.catch(() => {});
        throw e;
      }
    }
    await applyGrants(conn);
    const [row] = await conn<{ n: string }[]>`select count(*)::text as n from closari_migrations`;
    return Number(row?.n ?? 0);
  } finally {
    if (locked) await conn`select pg_advisory_unlock(${MIGRATE_LOCK})`.catch(() => {});
    conn.release();
  }
}

async function applyGrants(conn: ReservedSql): Promise<void> {
  const have = await conn<
    { rolname: string }[]
  >`select rolname from pg_roles where rolname = any(${ROLES}::text[])`;
  const missing = ROLES.filter((r) => !have.some((h) => h.rolname === r));
  if (missing.length && process.env.NODE_ENV !== "test")
    console.warn(`migrate: roles not found, their grants were skipped: ${missing.join(", ")}`);
  await conn`begin`;
  try {
    for (const s of statements("grants")) await conn.unsafe(s);
    await conn`commit`;
  } catch (e) {
    await conn`rollback`.catch(() => {});
    throw e;
  }
}

/** The number of applied migrations; 0 on an empty database. */
export async function schemaVersion(sql: Sql): Promise<number> {
  const [t] = await sql<
    { ok: boolean }[]
  >`select to_regclass('closari_migrations') is not null as ok`;
  if (!t?.ok) return 0;
  const [row] = await sql<{ n: string }[]>`select count(*)::text as n from closari_migrations`;
  return Number(row?.n ?? 0);
}
