import { proof } from "@closari/core";
import { getState, setState, toAddress } from "@closari/db";
import { safeErrorText } from "@closari/service";
import { sql as dsql } from "drizzle-orm";
import type { IndexerCtx, Job } from "../context.ts";
import { buildBundle } from "./bundle.ts";

type Row = { token: Buffer; day_id: number };
const BATCH = 20;
/** How many due days one query looks at, so days in backoff cannot fill the whole window. */
const WINDOW = 1_000;
/** A bundle with unavailable bytes (or an unread update fee) is retried after RETRY_AFTER_S, then at doubling
 *  intervals up to RETRY_MAX_S, for at most GIVE_UP_S from the first retry; then one warn alert says the bytes are
 *  permanently unavailable and it is left alone. RETRIES per tick at most. */
export const RETRY_AFTER_S = 300;
export const RETRY_MAX_S = 6 * 3_600;
export const GIVE_UP_S = 7 * 86_400;
const RETRIES = 5;
type RetryState = { n: number; first: number; gaveUp?: boolean };
const retryKey = (token: string, day: number) =>
  `indexer.bundleRetry:${token.toLowerCase()}:${day}`;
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
    const fp = proof.trustFingerprint();
    const book = failing.get(ix) ?? new Map<string, { until: number; n: number }>();
    failing.set(ix, book);
    const due = (await ix.db.execute(dsql`
      select s.token, s.day_id from settlements s
      left join proof_bundles b on b.token = s.token and b.day_id = s.day_id
      where s.kind = 0 and s.final and (
        b.token is null
        -- verified under other pinned trust (guardian sets, sources, quorum, verifier): verify again
        or (b.bundle->>'incomplete' is null
            and coalesce(b.bundle->'verification'->>'trust', '') <> ${fp})
        or exists (
          select 1 from markets m where m.token = s.token and m.day_id = s.day_id
          and m.final_block is not null and m.final_block > b.built_block))
      order by (b.token is not null), s.day_id, s.token limit ${WINDOW}`)) as unknown as Row[];
    // Next due time = built_at + the wait for the attempts so far (state n): the most overdue come first, so bundles
    // still waiting out a long interval cannot crowd out newer ones whose wait has passed.
    const candidates = (await ix.db.execute(dsql`
      select b.token, b.day_id from proof_bundles b
      left join service_state ss
        on ss.key = 'indexer.bundleRetry:0x' || encode(b.token, 'hex') || ':' || b.day_id
      where b.bundle->>'incomplete' is null
        and not coalesce((ss.value->>'gaveUp')::boolean, false)
        and (b.unavailable or exists (
          select 1 from settlement_submissions u
          where u.token = b.token and u.day_id = b.day_id
            and u.update_data is not null and u.update_fee_wei is null))
        and b.built_at + make_interval(secs => least(${RETRY_MAX_S}::double precision,
              ${RETRY_AFTER_S}::double precision * power(2, least(coalesce((ss.value->>'n')::int, 0), 20))))
            <= now()
      order by b.built_at + make_interval(secs => least(${RETRY_MAX_S}::double precision,
              ${RETRY_AFTER_S}::double precision * power(2, least(coalesce((ss.value->>'n')::int, 0), 20))))
      limit 50`)) as unknown as Row[];
    const retry: Row[] = [];
    const nowS = Math.floor(Date.now() / 1_000);
    for (const c of candidates) {
      if (retry.length >= RETRIES) break;
      const token = toAddress(c.token);
      const key = retryKey(token, c.day_id);
      const st = (await getState<RetryState>(ix.sql, key)) ?? { n: 0, first: nowS };
      if (nowS - st.first > GIVE_UP_S) {
        await setState(ix.sql, key, { ...st, gaveUp: true });
        await ix.alerts.raise(
          "proofBytesUnavailable",
          `proofBytesUnavailable:${token}:${c.day_id}`,
          "warn",
          "the update bytes of a settlement are permanently unavailable",
          { token, dayId: c.day_id, attempts: st.n },
        );
        continue;
      }
      retry.push(c);
    }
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
        const res = await buildBundle(ix, toAddress(r.token), r.day_id);
        book.delete(key);
        const token = toAddress(r.token);
        const rk = retryKey(token, r.day_id);
        const [feeGap] =
          (await ix.db.execute(dsql`select count(*)::int as n from settlement_submissions
          where token = ${r.token} and day_id = ${r.day_id} and update_data is not null and update_fee_wei is null`)) as unknown as {
            n: number;
          }[];
        if (res?.unavailable || (feeGap?.n ?? 0) > 0) {
          if (retry.includes(r)) {
            const st = (await getState<RetryState>(ix.sql, rk)) ?? { n: 0, first: nowS };
            await setState(ix.sql, rk, { ...st, n: st.n + 1 });
          }
        } else if (res) {
          // Any successful build (due or retry) ends the day's retries and resolves its permanent-failure alert.
          await ix.sql`delete from service_state where key = ${rk}`;
          await ix.alerts.clear(`proofBytesUnavailable:${token}:${r.day_id}`);
        }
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
