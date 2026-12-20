import { CHAIN_TABLES, type Sql } from "@closari/db";

const VOLATILE = [
  "checked_block",
  "updated_at",
  "created_at",
  "fetched_at",
  "built_at",
  "built_block",
  "id",
];
/** Every chain table except the per-process ones. block_hashes also holds each page's end block, and page
 *  boundaries depend on when ticks ran, so it is compared through the event rows' own block hashes instead. */
export const DUMP_TABLES = CHAIN_TABLES.filter((t) => t !== "indexer_meta" && t !== "block_hashes");

/** Sorted JSON rows of each table without the columns that depend on when a process ran. */
export async function dump(
  sql: Sql,
  tables: readonly string[] = DUMP_TABLES,
): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const t of tables) {
    const where = t === "pool_snapshots" ? "where trigger = 'event'" : "";
    const rows = await sql.unsafe(
      `select (to_jsonb(x) - '{${VOLATILE.join(",")}}'::text[]) as j from ${t} x ${where}`,
    );
    out[t] = rows.map((r) => JSON.stringify(r.j)).sort();
  }
  return out;
}
