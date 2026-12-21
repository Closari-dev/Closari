import { proof } from "@closari/core";
import { toAddress } from "@closari/db";
import { safeErrorText } from "@closari/service";
import { sql as dsql } from "drizzle-orm";
import type { IndexerCtx, Job } from "../context.ts";
import { buildBundle } from "./bundle.ts";

type Row = { token: Buffer; day_id: number; short: boolean; built: number | null };
const BATCH = 20;
/** How many due days one query looks at, so days in backoff cannot fill the whole window. */
const WINDOW = 1_000;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 900_000;
/** A bundle that passed every check it ran but stopped below the expected level (a read failed while it was built)
 *  is built again: 5 minutes after it was built, then doubling, at most every 6 hours. Guards come from the recorded
 *  void, so level 3 is the only check of the corporate-action and pause voids: a shortfall must not become final. */
export const SHORT_RETRY_BASE_S = 300;
export const SHORT_RETRY_MAX_S = 21_600;

type Book = {
  /** Builds that threw (an RPC error while reading the evidence). */
  failing: Map<string, { until: number; n: number }>;
  /** Rebuilds of a bundle below the expected level, per day. */
  short: Map<string, number>;
};
const books = new WeakMap<IndexerCtx, Book>();

/** The delay after `built` before a short bundle's next rebuild (n = rebuilds so far). */
export const shortRetryDelayS = (n: number) =>
  Math.min(SHORT_RETRY_MAX_S, SHORT_RETRY_BASE_S * 2 ** Math.min(n, 16));

/** Each tick: bundles for final closes without one, for bundles verified by another verifier version, for days whose
 *  markets became final after the build, and for bundles below the expected level (2, or 3 with an archive RPC) once
 *  their backoff has passed. One failing day does not hold back the others; the earliest failure is rethrown so the loop
 *  counts it. */
export const bundleJob: Job = {
  name: "bundles",
  everyMs: 0,
  async run(ix: IndexerCtx) {
    const book = books.get(ix) ?? { failing: new Map(), short: new Map() };
    books.set(ix, book);
    const expected = ix.archive ? 3 : 2;
    const stale = dsql`(b.bundle->>'incomplete' is null
        and coalesce(b.bundle->'verification'->>'verifier', '') <> ${proof.VERIFIER_VERSION})`;
    const later = dsql`exists (
        select 1 from markets m where m.token = s.token and m.day_id = s.day_id
        and m.final_block is not null and m.final_block > b.built_block)`;
    const short = dsql`(b.bundle->>'incomplete' is null and b.verify_ok and b.recompute_ok is not null
        and coalesce(b.bundle->'close'->>'finalKind', '') <> 'expired' and b.level < ${expected}
        and b.built_at <= now() - make_interval(secs => ${SHORT_RETRY_BASE_S}))`;
    const due = (await ix.db.execute(dsql`
      select s.token, s.day_id,
        (b.token is not null and not ${stale} and not ${later}) as short,
        extract(epoch from b.built_at)::float8 as built
      from settlements s
      left join proof_bundles b on b.token = s.token and b.day_id = s.day_id
      where s.kind = 0 and s.final and (b.token is null or ${stale} or ${later} or ${short})
      order by (b.token is not null), b.built_at, s.day_id, s.token
      limit ${WINDOW}`)) as unknown as Row[];
    const now = Date.now();
    const todo = due
      .filter((r) => {
        const key = `${toAddress(r.token)}|${r.day_id}`;
        if ((book.failing.get(key)?.until ?? 0) > now) return false;
        if (!r.short || r.built === null) return true;
        return now / 1_000 >= r.built + shortRetryDelayS(book.short.get(key) ?? 0);
      })
      .slice(0, BATCH);
    let failure: unknown;
    for (const r of todo) {
      const key = `${toAddress(r.token)}|${r.day_id}`;
      try {
        const res = await buildBundle(ix, toAddress(r.token), r.day_id);
        book.failing.delete(key);
        const stillShort =
          res?.verifyOk === true && res.recomputeOk !== null && res.level < expected;
        if (r.short && stillShort) book.short.set(key, (book.short.get(key) ?? 0) + 1);
        else if (!stillShort) book.short.delete(key);
      } catch (e) {
        const n = (book.failing.get(key)?.n ?? 0) + 1;
        book.failing.set(key, {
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
