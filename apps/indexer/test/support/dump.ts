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
 *  boundaries depend on when ticks ran, so it is compared through the event rows' own block hashes instead. The
 *  dropped `id` column is pyth_updates' serial id, which legitimately differs (withdraw_requests.id, the same name, is
 *  dropped with it and is checked by the derived tests). */
export const DUMP_TABLES: readonly string[] = [
  ...CHAIN_TABLES.filter((t) => t !== "indexer_meta" && t !== "block_hashes"),
  // The continuous aggregate (real time: the materialised part plus the rows past its watermark).
  "price_1m",
];

/** Sorted JSON rows of each table without the columns that depend on when a process ran. */
export async function dump(
  sql: Sql,
  tables: readonly string[] = DUMP_TABLES,
): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const t of tables) {
    const where = t === "pool_snapshots" ? "where trigger = 'event'" : "";
    // A bundle's verifiedAtBlock is the block it was verified at, which depends on when the indexer built it.
    const select =
      t === "proof_bundles"
        ? `select ((to_jsonb(x) - '{${VOLATILE.join(",")}}'::text[]) || jsonb_build_object('bundle', x.bundle #- '{verification,verifiedAtBlock}')) as j from ${t} x`
        : `select (to_jsonb(x) - '{${VOLATILE.join(",")}}'::text[]) as j from ${t} x ${where}`;
    const rows = await sql.unsafe(select);
    out[t] = rows.map((r) => JSON.stringify(r.j)).sort();
  }
  return out;
}
