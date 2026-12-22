import { proof } from "@closari/core";
import { type Sql, setState, toAddress } from "@closari/db";
import { safeErrorText } from "@closari/service";
import { sql as dsql } from "drizzle-orm";
import type { IndexerCtx, Job } from "../context.ts";
import { buildBundle } from "./bundle.ts";

type Row = {
  token: Buffer;
  day_id: number;
  short: boolean;
  built: number | null;
  /** Short rebuilds so far (persisted); `tracked`: the day has a stored short-rebuild state. */
  n: number;
  tracked: boolean;
};
const BATCH = 20;
/** How many due days one query looks at, so days in backoff cannot fill the whole window. */
const WINDOW = 1_000;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 900_000;
/** Failed builds of one day in a row (an RPC error while reading its evidence) at which `proofBuildFailing` is raised. */
export const BUILD_FAIL_ALERT = 3;
/** A settled day's bundle that failed a check (a node that did not know a round yet, or a real mismatch), or that
 *  passed every check it ran but stopped below the expected level (a read failed while it was built), is short: it is
 *  built again 5 minutes after it was built, then doubling, at most every 6 hours, up to SHORT_REBUILD_CAP times. The
 *  monitor's alerts about it stay open meanwhile and resolve once a rebuild passes. Guards come from the recorded void,
 *  so level 3 is the only check of the corporate-action and pause voids: a capped day stays visible (the monitor's
 *  alerts and proofLevelStuck stay open) and can be queued again (see REQUEUE_SQL). */
export const SHORT_RETRY_BASE_S = 300;
export const SHORT_RETRY_MAX_S = 21_600;
/** Rebuilds of a short bundle per day, at most. The count is stored (service_state) so a restart does not reset it; at
 *  the cap the day stops being queued and one warn alert, `proofLevelStuck`, is raised. The cap is not final: an
 *  indexer start whose RPC serves historical state clears every capped day (requeueCapped), and an operator can clear
 *  every day's count by hand with REQUEUE_SQL. A rebuild for another reason (a new verifier, markets final after the
 *  build) also starts the count again. A shortfall that comes only from same-block level-3 notes is fixed by chain
 *  history and is not queued again (a rebuild would give the same level; the monitor raises proofLevelSameBlock). */
export const SHORT_REBUILD_CAP = 8;
const SHORT_STATE = "indexer.proofShort:";
/** Queues every short day again, capped or same-block, with a fresh count (apps/indexer/README.md). */
export const REQUEUE_SQL = "delete from service_state where key like 'indexer.proofShort:%'";

/** On an indexer start whose RPC serves historical state: capped days are queued again with a fresh count (a recovered
 *  archive RPC retries them), and their stuck alerts are resolved (raised again if a day reaches the cap again).
 *  Gives the number of days queued. */
export async function requeueCapped(sql: Sql): Promise<number> {
  const gone = await sql<{ key: string }[]>`
    delete from service_state where key like ${`${SHORT_STATE}%`} and value->>'stop' = 'cap' returning key`;
  await sql`update alerts set resolved_at = now() where code = 'proofLevelStuck' and resolved_at is null`;
  return gone.length;
}
type ShortState = { n: number; stop?: "sameBlock" | "cap" };
const shortKey = (token: Buffer, dayId: number) =>
  `${SHORT_STATE}0x${token.toString("hex")}:${dayId}`;

type Book = {
  /** Builds that threw (an RPC error while reading the evidence). */
  failing: Map<string, { until: number; n: number }>;
};
const books = new WeakMap<IndexerCtx, Book>();

/** The delay after `built` before a short bundle's next rebuild (n = rebuilds so far). */
export const shortRetryDelayS = (n: number) =>
  Math.min(SHORT_RETRY_MAX_S, SHORT_RETRY_BASE_S * 2 ** Math.min(n, 16));

/** Each tick: bundles for final closes without one, for bundles verified by another verifier version, for days whose
 *  markets became final after the build, and for settled days' bundles that failed a check or stopped below the expected
 *  level (2, or 3 with an archive RPC) once their backoff has passed. One failing day does not hold back the others;
 *  the earliest failure is rethrown, so the loop logs the run as failed. The loop's own alert (`jobFailed:bundles`,
 *  three failed runs in a row) does not see one day that keeps failing: the day is in backoff on the next tick, which
 *  then has nothing due and passes. So failures are counted per day here, and the third in a row raises
 *  `proofBuildFailing`, which resolves when the day builds or is no longer due. */
export const bundleJob: Job = {
  name: "bundles",
  everyMs: 0,
  async run(ix: IndexerCtx) {
    const book = books.get(ix) ?? { failing: new Map() };
    books.set(ix, book);
    const expected = ix.archive ? 3 : 2;
    const stale = dsql`(b.bundle->>'incomplete' is null
        and coalesce(b.bundle->'verification'->>'verifier', '') <> ${proof.VERIFIER_VERSION})`;
    const later = dsql`exists (
        select 1 from markets m where m.token = s.token and m.day_id = s.day_id
        and m.final_block is not null and m.final_block > b.built_block)`;
    // An incomplete bundle and an expired day's come from the database alone: a rebuild gives the same result.
    const short = dsql`(b.bundle->>'incomplete' is null
        and coalesce(b.bundle->'close'->>'finalKind', '') <> 'expired'
        and (not b.verify_ok or b.level < ${expected})
        and b.built_at <= now() - make_interval(secs => ${SHORT_RETRY_BASE_S})
        and ps.value->>'stop' is null)`;
    const due = (await ix.db.execute(dsql`
      select s.token, s.day_id,
        (b.token is not null and not ${stale} and not ${later}) as short,
        extract(epoch from b.built_at)::float8 as built,
        coalesce((ps.value->>'n')::int, 0) as n, (ps.key is not null) as tracked
      from settlements s
      left join proof_bundles b on b.token = s.token and b.day_id = s.day_id
      left join service_state ps on ps.key = ${SHORT_STATE} || '0x' || encode(s.token, 'hex') || ':' || s.day_id::text
      where s.kind = 0 and s.final and (b.token is null or ${stale} or ${later} or ${short})
      order by (b.token is not null), b.built_at, s.day_id, s.token
      limit ${WINDOW}`)) as unknown as Row[];
    const failingKey = (r: Row) => `proofBuildFailing:${toAddress(r.token)}:${r.day_id}`;
    // A day that is no longer due (say the expected level went down with RPC_ARCHIVE) never builds to clear its alert.
    if (due.length < WINDOW)
      await ix.alerts.settle("proofBuildFailing:", new Set(due.map(failingKey)));
    const now = Date.now();
    const todo = due
      .filter((r) => {
        const key = `${toAddress(r.token)}|${r.day_id}`;
        if ((book.failing.get(key)?.until ?? 0) > now) return false;
        if (!r.short || r.built === null) return true;
        return now / 1_000 >= r.built + shortRetryDelayS(r.n);
      })
      .slice(0, BATCH);
    let failure: unknown;
    for (const r of todo) {
      const token = toAddress(r.token);
      const key = `${token}|${r.day_id}`;
      const failing = failingKey(r);
      try {
        const res = await buildBundle(ix, token, r.day_id);
        book.failing.delete(key);
        // Also when this process counted no failure: the alert may be from before a restart.
        await ix.alerts.clear(failing);
        const stillShort = res?.settled === true && (!res.verifyOk || res.level < expected);
        await recordShort(ix, r, stillShort, res?.sameBlock === true);
      } catch (e) {
        const n = (book.failing.get(key)?.n ?? 0) + 1;
        book.failing.set(key, {
          n,
          until: Date.now() + Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (n - 1)),
        });
        const error = safeErrorText(e);
        ix.log("error", "bundle build failed", { day: r.day_id, error, failures: n });
        if (n >= BUILD_FAIL_ALERT)
          await ix.alerts.raise(
            "proofBuildFailing",
            failing,
            "warn",
            "a day's settlement record keeps failing to build",
            { token, dayId: r.day_id, failures: n, error },
          );
        failure ??= e;
      }
    }
    if (failure !== undefined) throw failure;
  },
};

/** After a build: a short rebuild counts toward the cap; any other build (a new bundle, a new verifier, markets final
 *  after the build) starts the count again. A day that reached its level, or was rebuilt for another reason, has its
 *  state and its stuck alert cleared. */
async function recordShort(
  ix: IndexerCtx,
  r: Row,
  stillShort: boolean,
  sameBlock: boolean,
): Promise<void> {
  const key = shortKey(r.token, r.day_id);
  const token = toAddress(r.token);
  const stuck = `proofLevelStuck:${token}:${r.day_id}`;
  if (r.tracked && (!stillShort || !r.short))
    await ix.sql`delete from service_state where key = ${key}`;
  // Also after a manual REQUEUE_SQL (no state left): a day that reached its level has no stuck alert.
  if (!stillShort || (r.tracked && !r.short)) await ix.alerts.clear(stuck);
  if (!stillShort) return;
  const n = r.short ? r.n + 1 : 0;
  if (sameBlock) {
    await setState(ix.sql, key, { n, stop: "sameBlock" } satisfies ShortState);
    return;
  }
  if (!r.short) return;
  if (n < SHORT_REBUILD_CAP) {
    await setState(ix.sql, key, { n } satisfies ShortState);
    return;
  }
  await setState(ix.sql, key, { n, stop: "cap" } satisfies ShortState);
  await ix.alerts.raise(
    "proofLevelStuck",
    stuck,
    "warn",
    "a day's settlement record still fails a check or stays below the expected verification level after every rebuild; it is no longer rebuilt",
    {
      token,
      dayId: r.day_id,
      rebuilds: n,
      expected: ix.archive ? 3 : 2,
      requeue: `restart the indexer on an archive RPC, or run: ${REQUEUE_SQL}`,
    },
  );
}
