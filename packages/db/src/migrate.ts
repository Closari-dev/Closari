import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ReservedSql } from "postgres";
import type { Sql } from "./client.ts";

export const SCHEMA_VERSION = 4;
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

const codeOf = (e: unknown): unknown => (e as { code?: unknown } | null)?.code;
/** lock_timeout ran out. */
const LOCK_NOT_AVAILABLE = "55P03";
const DEADLOCK = "40P01";

/** Applies pending migrations (spec D49), one transaction for each, then the idempotent role grants
 *  (`drizzle/grants.sql`). Two starting services never race: each transaction begins with a lock on closari_migrations
 *  that only one can hold, and reads there what is left to do. An advisory lock would not do: every role may take one,
 *  and the API's must not be able to keep the indexer from starting. This one needs a right to write the table, and
 *  the API's SELECT on it conflicts with nothing. Waits up to `lockTimeoutMs` (default 120 s) for a lock. Recorded
 *  migrations must match the journal. Returns the schema version. */
export async function migrate(sql: Sql, opts: { lockTimeoutMs?: number } = {}): Promise<number> {
  const conn = await sql.reserve();
  const deadline = Date.now() + (opts.lockTimeoutMs ?? 120_000);
  /** One transaction under the lock. */
  const locked = async <T>(run: () => Promise<T>): Promise<T> => {
    await conn`begin`;
    try {
      const left = Math.max(1, deadline - Date.now());
      await conn`select set_config('lock_timeout', ${`${left}ms`}, true)`;
      await conn`lock table closari_migrations in share row exclusive mode`.catch((e) => {
        throw codeOf(e) === LOCK_NOT_AVAILABLE
          ? new Error("migrate: timed out waiting for the migration lock")
          : e;
      });
      const result = await run();
      await conn`commit`;
      return result;
    } catch (e) {
      await conn`rollback`.catch(() => {});
      throw e;
    }
  };
  try {
    await createJournalTable(conn);
    const entries = journal();
    let current: Entry | undefined;
    const next = () =>
      locked(async () => {
        const done = await recorded(conn, entries);
        current = entries.find((m) => !done.has(m.idx));
        if (!current) {
          await applyGrants(conn);
          return false;
        }
        for (const s of statements(current.tag)) await conn.unsafe(s);
        await conn`insert into closari_migrations (id, tag) values (${current.idx}, ${current.tag})`;
        return true;
      });
    for (let more = true; more; )
      try {
        current = undefined;
        more = await next();
      } catch (e) {
        // A build before this one has an advisory lock instead, so for a moment during an update both can be at the same
        // migration. Postgres lets one through. If that was the other, this one goes on with what is left.
        const id = current?.idx ?? -1;
        const others = (await recorded(conn, entries)).has(id);
        if (!others && !(codeOf(e) === DEADLOCK && Date.now() < deadline)) throw e;
      }
    const [row] = await conn<{ n: string }[]>`select count(*)::text as n from closari_migrations`;
    return Number(row?.n ?? 0);
  } finally {
    conn.release();
  }
}

/** `if not exists` still fails when another one creates it at the same moment; then it exists. */
async function createJournalTable(conn: ReservedSql): Promise<void> {
  const create = () => conn`create table if not exists closari_migrations (
    id integer primary key, tag text not null, applied_at timestamptz not null default now())`;
  await create().catch(create);
}

/** The migrations that the database has. Each must be one of the journal's. */
async function recorded(conn: ReservedSql, entries: Entry[]): Promise<Set<number>> {
  const rows = await conn<{ id: number; tag: string }[]>`select id, tag from closari_migrations`;
  for (const { id, tag } of rows) {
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
  return new Set(rows.map((r) => r.id));
}

/** In the caller's transaction. */
async function applyGrants(conn: ReservedSql): Promise<void> {
  const have = await conn<
    { rolname: string }[]
  >`select rolname from pg_roles where rolname = any(${ROLES}::text[])`;
  const missing = ROLES.filter((r) => !have.some((h) => h.rolname === r));
  if (missing.length && process.env.NODE_ENV !== "test")
    console.warn(`migrate: roles not found, their grants were skipped: ${missing.join(", ")}`);
  for (const s of statements("grants")) await conn.unsafe(s);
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
