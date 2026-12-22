import type { Sql } from "./client.ts";

export type RetryOpts = { attempts?: number; backoffMs?: number };

/**
 * Runs a refresh of `price_1m`, again while Timescale's own policy is refreshing it (every minute, and right after the
 * migration that makes it). By default 5 attempts over 2.5 s. False when the policy was still at it then; any other
 * error is thrown at once.
 */
export async function pastConcurrentRefresh(
  run: () => Promise<unknown>,
  opts: RetryOpts = {},
): Promise<boolean> {
  const attempts = opts.attempts ?? 5;
  for (let i = 1; ; i++) {
    try {
      await run();
      return true;
    } catch (e) {
      if (!isConcurrentRefresh(e)) throw e;
      if (i >= attempts) return false;
      await new Promise((r) => setTimeout(r, (opts.backoffMs ?? 250) * i));
    }
  }
}

/** Rebuilds `price_1m` from `fromTs` (unix seconds, a Date, or null for all history) to the present.
 *  Run it after a catch-up or resync: the background policy only reads invalidations, and a bulk backfill is
 *  cheaper through one explicit refresh. CALL cannot run inside a transaction, so pass the pool, not a `tx`.
 *  Timescale refreshes only the buckets wholly inside the window, so the start is moved down to its minute.
 *  False when it gave up on a concurrent refresh. Nothing is lost then: the rows written and deleted meanwhile are on
 *  Timescale's list of invalidations, and the policy's next run, within a minute or two, takes them in. Until then a
 *  chart can miss or keep a minute below the aggregate's watermark. So a caller need not wait longer, and the
 *  indexer's tick must not. */
export async function refreshPrice1m(
  sql: Sql,
  fromTs: Date | number | null = null,
  opts: RetryOpts = {},
): Promise<boolean> {
  const from =
    fromTs === null
      ? "NULL"
      : `'${new Date(Math.floor((fromTs instanceof Date ? fromTs.getTime() : fromTs * 1000) / 60_000) * 60_000).toISOString()}'::timestamptz`;
  return pastConcurrentRefresh(
    () => sql.unsafe(`call refresh_continuous_aggregate('price_1m', ${from}, NULL)`),
    opts,
  );
}

/** Timescale's own refusal. A lock timeout has the same code (55P03) and is another failure. */
function isConcurrentRefresh(e: unknown): boolean {
  const x = e as { code?: string; message?: string } | null;
  return x?.code === "55P03" && /due to a concurrent refresh/.test(x.message ?? "");
}
