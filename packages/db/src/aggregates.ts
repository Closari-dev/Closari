import type { Sql } from "./client.ts";

/** Rebuilds `price_1m` from `fromTs` (unix seconds, a Date, or null for all history) to the present.
 *  Run it after a catch-up or resync: the background policy only reads invalidations, and a bulk backfill is
 *  cheaper through one explicit refresh. CALL cannot run inside a transaction, so pass the pool, not a `tx`.
 *  Timescale refreshes only the buckets wholly inside the window, so the start is moved down to its minute. */
export async function refreshPrice1m(sql: Sql, fromTs: Date | number | null = null): Promise<void> {
  const from =
    fromTs === null
      ? "NULL"
      : `'${new Date(Math.floor((fromTs instanceof Date ? fromTs.getTime() : fromTs * 1000) / 60_000) * 60_000).toISOString()}'::timestamptz`;
  await sql.unsafe(`call refresh_continuous_aggregate('price_1m', ${from}, NULL)`);
}
