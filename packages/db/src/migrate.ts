import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Sql } from "./client.ts";

export const SCHEMA_VERSION = 2;
export const MIGRATE_LOCK = 73_516_001;
const DIR = join(import.meta.dir, "..", "drizzle");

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
 *  services never race, and one transaction per migration. Returns the schema version. */
export async function migrate(sql: Sql): Promise<number> {
  const conn = await sql.reserve();
  try {
    await conn`select pg_advisory_lock(${MIGRATE_LOCK})`;
    await conn`create table if not exists closari_migrations (
      id integer primary key, tag text not null, applied_at timestamptz not null default now())`;
    const done = new Set(
      (await conn<{ id: number }[]>`select id from closari_migrations`).map((r) => r.id),
    );
    for (const m of journal()) {
      if (done.has(m.idx)) continue;
      await conn`begin`;
      try {
        for (const s of statements(m.tag)) await conn.unsafe(s);
        await conn`insert into closari_migrations (id, tag) values (${m.idx}, ${m.tag})`;
        await conn`commit`;
      } catch (e) {
        await conn`rollback`;
        throw e;
      }
    }
    const [row] = await conn<{ n: string }[]>`select count(*)::text as n from closari_migrations`;
    return Number(row?.n ?? 0);
  } finally {
    await conn`select pg_advisory_unlock(${MIGRATE_LOCK})`.catch(() => {});
    conn.release();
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
