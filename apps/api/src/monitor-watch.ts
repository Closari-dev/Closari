import type { Sql } from "@closari/db";
import type { ApiDeps } from "./deps.ts";

export const MONITOR_STALE_S = 300;
export const WATCH_EVERY_MS = 30_000;

/** The monitor's loops whose silence would pass for "nothing to report", each with the time of its last completed run
 *  (unix seconds, null: none yet). The timelock is watched on a loop of its own. */
export async function monitorRuns(
  sql: Sql,
): Promise<{ checks: number | null; timelock: number | null }> {
  const rows = await sql<{ key: string; at: number }[]>`
    select key, case key when 'indexer.lastMonitor' then (value #>> '{}')::float8
      else extract(epoch from updated_at)::float8 end as at
    from service_state where key in ('indexer.lastMonitor', 'indexer.timelock')`;
  const at = (key: string) => {
    const row = rows.find((r) => r.key === key);
    return row ? Math.floor(Number(row.at)) : null;
  };
  return { checks: at("indexer.lastMonitor"), timelock: at("indexer.timelock") };
}

/** The monitor runs in the indexer and cannot report its own end, so the API does: the answer raises `monitorStale`
 *  when a loop has completed no run for five minutes, and clears it once all do again. A loop that never ran counts
 *  from now, the API's start. */
export function watchMonitor(deps: ApiDeps): () => Promise<void> {
  const start = deps.now();
  return async () => {
    const runs = await monitorRuns(deps.sql);
    const late = [
      { what: "the monitor's checks", at: runs.checks },
      { what: "the timelock's watch", at: runs.timelock },
    ]
      .map((l) => ({ ...l, age: deps.now() - (l.at ?? start) }))
      .filter((l) => l.age > MONITOR_STALE_S);
    if (late.length === 0) return deps.alerts.clear("monitorStale");
    const which = late.map((l) => `of ${l.what} for ${Math.floor(l.age / 60)} minutes`);
    await deps.alerts.raise(
      "monitorStale",
      "monitorStale",
      `No completed run ${which.join(" and ")}: a missing alert means nothing now.`,
      { checksLastRun: runs.checks, timelockLastRun: runs.timelock },
    );
  };
}
