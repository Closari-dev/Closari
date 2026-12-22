// Is the next session listed? The keeper lists it minutes after the bell of the day before, and only the keeper says when
// it could not. A keeper that is gone says nothing, so the monitor looks too, while there is still time to act.
import { toAddress } from "@closari/db";
import { sql as dsql } from "drizzle-orm";
import type { Address } from "viem";
import type { Finding, IndexerCtx, Job } from "../context.ts";
import { getCursor } from "../meta.ts";
import type { MonitorChain } from "./data.ts";
import { inSync, MonitorRun } from "./monitor.ts";

/** From this long before the open on, a day without its listing is an alert, and until the bell. The day's markets
 *  trade only until the open, so every hour without them counts. The keeper lists at the latest LIST_WAIT_SECONDS
 *  (2.5 hours) after the bell of the day before, which is three hours before this. */
export const LISTED_BEFORE_OPEN = 12 * 3_600;
/** MarketFactory.listDay refuses a day from this long before its open on (TooLate). */
export const LISTING_ENDS_BEFORE_OPEN = 3_600;
/** A token that has just joined the allow-list is given this long. */
const JOINING = 900;

export type SessionToken = {
  token: Address;
  ticker: string;
  dayId: number;
  openTs: number;
  closeTs: number;
  earlyClose: boolean;
  /** Skipped by the guardian. */
  skipped: boolean;
  listed: boolean;
  /** The time of the token's earliest AssetSet. */
  since: number;
};

/** The listed tokens without a day in a session that opens soon or is open. An early close that no token has is left out on
 *  purpose (the keeper's LIST_EARLY_CLOSE), and so is everything while the guardian has paused listing. */
export function unlistedSessions(rows: SessionToken[], paused: boolean, now: number): Finding[] {
  if (paused) return [];
  const used = new Set(rows.filter((r) => r.listed).map((r) => r.dayId));
  return rows
    .filter((r) => now >= r.openTs - LISTED_BEFORE_OPEN && now < r.closeTs)
    .filter((r) => !r.listed && !r.skipped && (!r.earlyClose || used.has(r.dayId)))
    .filter((r) => now - r.since >= JOINING && r.since < r.openTs - LISTING_ENDS_BEFORE_OPEN)
    .map((r) => ({
      code: "nextDayUnlisted",
      key: `nextDayUnlisted:${r.token}:${r.dayId}`,
      msg:
        now < r.openTs - LISTING_ENDS_BEFORE_OPEN
          ? "the next session opens in less than 12 hours and a listed token has no day in it"
          : "a listed token has no day in this session, and it can no longer be listed",
      detail: { token: r.token, ticker: r.ticker, dayId: r.dayId, openTs: r.openTs },
    }));
}

async function sessionTokens(ix: IndexerCtx, now: number): Promise<SessionToken[]> {
  const rows = (await ix.db.execute(dsql`
    select a.token, a.ticker, c.day_id, c.early_close, (l.token is not null) as listed,
      extract(epoch from c.open_ts)::float8 as open, extract(epoch from c.close_ts)::float8 as close,
      exists (select 1 from jsonb_array_elements_text(c.skipped) x
              where lower(x) = '0x' || encode(a.token, 'hex')) as skipped,
      (select extract(epoch from min(e.ts))::float8 from config_events e
       where e.kind = 'AssetSet' and lower(e.args->>'token') = '0x' || encode(a.token, 'hex')) as since
    from calendar_days c cross join assets a
    left join listings l on l.token = a.token and l.day_id = c.day_id
    where a.listed and c.onchain and extract(epoch from c.close_ts) > ${now}
      and extract(epoch from c.open_ts) <= ${now + LISTED_BEFORE_OPEN}`)) as unknown as {
    token: Buffer;
    ticker: string;
    day_id: number;
    early_close: boolean;
    listed: boolean;
    open: number;
    close: number;
    skipped: boolean;
    since: number | null;
  }[];
  return rows.map((r) => ({
    token: toAddress(r.token),
    ticker: r.ticker,
    dayId: r.day_id,
    openTs: r.open,
    closeTs: r.close,
    earlyClose: r.early_close,
    skipped: r.skipped,
    listed: r.listed,
    since: r.since ?? 0,
  }));
}

async function listingPaused(ix: IndexerCtx): Promise<boolean> {
  const [row] = (await ix.db.execute(dsql`
    select args->>'paused' as paused from config_events where kind = 'ListingPaused'
    order by block desc, log_index desc limit 1`)) as unknown as { paused: string }[];
  return row?.paused === "true";
}

export function nextListingJob(chain: Pick<MonitorChain, "heads">): Job {
  return {
    name: "monitor.nextListing",
    everyMs: 60_000,
    async run(ix) {
      const cur = await getCursor(ix.db);
      const head = (chain.heads ? await chain.heads() : ix.heads).primary;
      // While the database is behind, a listing that it does not have says nothing.
      if (!cur || !(await inSync(ix, cur.block, head))) return;
      const now = (await ix.reader.block(cur.block)).timestamp;
      const run = new MonitorRun(ix);
      await run.load();
      const rows = await sessionTokens(ix, now);
      await run.raiseAndSettle(
        "nextDayUnlisted:",
        unlistedSessions(rows, await listingPaused(ix), now),
      );
    },
  };
}
