import { toAddress } from "@closari/db";
import { safeErrorText } from "@closari/service";
import { sql as dsql } from "drizzle-orm";
import type { IndexerCtx, Job } from "../context.ts";
import { buildBundle } from "./bundle.ts";

type Row = { token: Buffer; day_id: number };
const BATCH = 20;
/** How many due days one query looks at, so days in backoff cannot fill the whole window. */
const WINDOW = 1_000;
/** A bundle with unavailable bytes (or an unread update fee) is retried at most every RETRY_AFTER_S, RETRIES per tick. */
export const RETRY_AFTER_S = 300;
const RETRIES = 5;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 900_000;

/** Days that failed (an RPC error) wait out an exponential backoff, so a few failing days never starve the rest. */
const failing = new WeakMap<IndexerCtx, Map<string, { until: number; n: number }>>();

/** Each tick: bundles for final closes without one, for days whose markets became final after the build, and a
 *  bounded number of retries for bundles whose bytes or fee were unavailable. One failing day does not hold back
 *  the others; the first failure is rethrown so the loop counts it. */
export const bundleJob: Job = {
  name: "bundles",
  everyMs: 0,
  async run(ix: IndexerCtx) {
    const book = failing.get(ix) ?? new Map<string, { until: number; n: number }>();
    failing.set(ix, book);
    const due = (await ix.db.execute(dsql`
      select s.token, s.day_id from settlements s
      left join proof_bundles b on b.token = s.token and b.day_id = s.day_id
      where s.kind = 0 and s.final and (
        b.token is null or exists (
          select 1 from markets m where m.token = s.token and m.day_id = s.day_id
          and m.final_block is not null and m.final_block > b.built_block))
      order by s.day_id, s.token limit ${WINDOW}`)) as unknown as Row[];
    const retry = (await ix.db.execute(dsql`
      select b.token, b.day_id from proof_bundles b
      where b.bundle->>'incomplete' is null
        and b.built_at < now() - make_interval(secs => ${RETRY_AFTER_S})
        and (b.unavailable or exists (
          select 1 from settlement_submissions u
          where u.token = b.token and u.day_id = b.day_id
            and u.update_data is not null and u.update_fee_wei is null))
      order by b.built_at limit ${RETRIES}`)) as unknown as Row[];
    const now = Date.now();
    const ready = (rows: Row[]) =>
      rows.filter((r) => (book.get(`${toAddress(r.token)}|${r.day_id}`)?.until ?? 0) <= now);
    const fresh = ready(due).slice(0, BATCH);
    const todo = [
      ...fresh,
      ...ready(retry).filter(
        (r) => !fresh.some((x) => x.day_id === r.day_id && Buffer.compare(x.token, r.token) === 0),
      ),
    ];
    let failure: unknown;
    for (const r of todo) {
      const key = `${toAddress(r.token)}|${r.day_id}`;
      try {
        await buildBundle(ix, toAddress(r.token), r.day_id);
        book.delete(key);
      } catch (e) {
        const n = (book.get(key)?.n ?? 0) + 1;
        book.set(key, {
          n,
          until: Date.now() + Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (n - 1)),
        });
        ix.log("error", "bundle build failed", {
          day: r.day_id,
          error: safeErrorText(e),
          failures: n,
        });
        failure ??= e;
      }
    }
    if (failure !== undefined) throw failure;
  },
};
