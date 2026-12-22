import { CHAIN_TABLES, type Sql } from "@closari/db";
import { aggregateDue } from "../../src/aggregate.ts";

/** Per table, the columns that depend on when a process ran (wall clock, or the block a job happened to run at).
 *  Chain columns of the same name (settlements, close_settlements and close_rounds `updated_at`) are compared. */
const VOLATILE: Readonly<Record<string, readonly string[]>> = {
  indexer_cursor: ["updated_at"],
  positions: ["checked_block"],
  close_rounds: ["fetched_at"],
  proof_bundles: ["built_at", "built_block"],
};
/** Every chain table except the per-process ones. block_hashes also holds each page's end block, and page
 *  boundaries depend on when ticks ran, so it is compared through the event rows' own block hashes instead. */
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
  // It would compare now and then, and fail now and then: price_1m is refreshed in the background.
  if (tables.includes("price_1m") && (await aggregateDue(sql)))
    throw new Error("a refresh of price_1m is due: wait for aggregateRefreshed(ix) before dump()");
  const out: Record<string, string[]> = {};
  for (const t of tables) {
    const where = t === "pool_snapshots" ? "where trigger = 'event'" : "";
    const drop = `'{${(VOLATILE[t] ?? []).join(",")}}'::text[]`;
    // A bundle's verifiedAtBlock is the block it was verified at, which depends on when the indexer built it.
    const select =
      t === "proof_bundles"
        ? `select ((to_jsonb(x) - ${drop}) || jsonb_build_object('bundle', x.bundle #- '{verification,verifiedAtBlock}')) as j from ${t} x`
        : `select (to_jsonb(x) - ${drop}) as j from ${t} x ${where}`;
    const rows = await sql.unsafe(select);
    out[t] = rows.map((r) => JSON.stringify(r.j)).sort();
  }
  return out;
}
