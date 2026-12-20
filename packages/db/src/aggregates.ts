import type { Sql } from "./client.ts";

/** Rebuilds `price_1m` from `fromTs` (unix seconds, a Date, or null for all history) to the present.
 *  Run it after a catch-up or resync: the background policy only reads invalidations, and a bulk backfill is
 *  cheaper through one explicit refresh. CALL cannot run inside a transaction, so pass the pool, not a `tx`.
 *  Timescale refreshes only the buckets wholly inside the window, so the start is moved down to its minute. */
export async function refreshPrice1m(
  sql: Sql,
  fromTs: Date | number | null = null,
  opts: { attempts?: number; backoffMs?: number } = {},
): Promise<void> {
  const from =
    fromTs === null
      ? "NULL"
      : `'${new Date(Math.floor((fromTs instanceof Date ? fromTs.getTime() : fromTs * 1000) / 60_000) * 60_000).toISOString()}'::timestamptz`;
  const attempts = opts.attempts ?? 5;
  for (let i = 1; ; i++) {
    try {
      await sql.unsafe(`call refresh_continuous_aggregate('price_1m', ${from}, NULL)`);
      return;
    } catch (e) {
      if (!isConcurrentRefresh(e)) throw e;
      // Timescale's background policy is refreshing the same aggregate: wait a little, then leave the range to it.
      if (i >= attempts) return;
      await new Promise((r) => setTimeout(r, (opts.backoffMs ?? 250) * i));
    }
  }
}

/** Postgres 55P03 (lock not available), or Timescale's "concurrent refresh" message. */
function isConcurrentRefresh(e: unknown): boolean {
  const x = e as { code?: string; message?: string };
  return x?.code === "55P03" || /concurrent refresh/i.test(x?.message ?? "");
}
