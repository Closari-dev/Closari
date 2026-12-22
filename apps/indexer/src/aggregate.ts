import { type Db, refreshPrice1m, type Sql, type Tx } from "@closari/db";
import { sql as dsql } from "drizzle-orm";
import type { IndexerCtx, Job } from "./context.ts";

/** service_state key: the unix time from which price_1m must be refreshed (0: all of it). Kept until a refresh that
 *  began after the mark was set has succeeded, over restarts too. */
export const AGGREGATE_FROM = "indexer.aggregateFrom";

/** Remembers that price_1m must be refreshed from `from` on; the earliest of several marks counts. The time of the
 *  mark tells a new one from the one that a running refresh is about to settle. */
const mark = (from: number) => dsql`insert into service_state (key, value, updated_at)
  values (${AGGREGATE_FROM}, to_jsonb(${String(from)}::bigint), clock_timestamp())
  on conflict (key) do update set updated_at = excluded.updated_at,
    value = to_jsonb(least((service_state.value #>> '{}')::bigint, (excluded.value #>> '{}')::bigint))`;

/** Pass the transaction whose rows make the refresh due, so that neither is stored without the other. */
export async function markAggregateDue(db: Db | Tx, from: number): Promise<void> {
  await db.execute(mark(from));
}

type Due = { from: string; at: string };
async function due(sql: Sql): Promise<Due | undefined> {
  const [row] = await sql<Due[]>`select value #>> '{}' as from, updated_at::text as at
    from service_state where key = ${AGGREGATE_FROM}`;
  return row;
}

export const aggregateDue = async (sql: Sql): Promise<boolean> => (await due(sql)) !== undefined;

/** Does the refresh that is due, if any, and forgets it once it succeeded. It stays due when Timescale's own refresh
 *  was still running after `attempts` tries, and when it was marked again meanwhile. Says whether nothing is due. */
export async function refreshDue(sql: Sql, attempts: number): Promise<boolean> {
  const d = await due(sql);
  return d ? settle(sql, d, attempts) : true;
}

async function settle(sql: Sql, d: Due, attempts: number): Promise<boolean> {
  const from = Number(d.from);
  if (!(await refreshPrice1m(sql, from > 0 ? from : null, { attempts }))) return false;
  await sql`delete from service_state where key = ${AGGREGATE_FROM} and updated_at = ${d.at}::timestamptz`;
  return !(await aggregateDue(sql));
}

/** Each indexer's refresh: whether one is running, and how the latest that ended had failed. */
const refreshes = new WeakMap<Sql, { running: boolean; failed?: { error: unknown } }>();

/** Each tick, after ingestion. A refresh can take long, and Timescale's own can be in its way, so no tick waits for it:
 *  the job starts it and later ticks see to it that it is done. A failure is thrown on every tick until a refresh
 *  succeeds, so one that keeps failing raises the job's alert. */
export const aggregateJob: Job = {
  name: "price1m.refresh",
  everyMs: 0,
  async run({ sql }: IndexerCtx) {
    const r = refreshes.get(sql) ?? { running: false };
    refreshes.set(sql, r);
    // The mark is read here, not in the background: one that is set after this tick is not this refresh's to settle.
    const d = r.running ? undefined : await due(sql);
    if (d) {
      r.running = true;
      void settle(sql, d, 1)
        .then(
          () => {
            r.failed = undefined;
          },
          (error: unknown) => {
            r.failed = { error };
          },
        )
        .finally(() => {
          r.running = false;
        });
    }
    if (r.failed) throw r.failed.error;
  },
};
