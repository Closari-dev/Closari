// Is the next session listed? The keeper lists it minutes after the bell of the day before, and only the keeper says when
// it could not. A keeper that is gone says nothing, so the monitor looks too, while there is still time to act.
import { calendar, leftOut, steps } from "@closari/core";
import { toAddress } from "@closari/db";
import { byView, leftOutOf } from "@closari/service";
import { sql as dsql } from "drizzle-orm";
import type { Address } from "viem";
import type { Finding, IndexerCtx, Job } from "../context.ts";
import { getCursor } from "../meta.ts";
import type { MonitorChain } from "./data.ts";
import { inSync, MonitorRun } from "./monitor.ts";
import {
  listAgeFindings,
  openQuestionFindings,
  STEP_NOTICE,
  type StepStates,
  skipFindings,
  stepFindings,
} from "./steps.ts";

/** From this long before the open on, a day without its listing is an alert, and until the bell. The day's markets
 *  trade only until the open, so every hour without them counts. The keeper lists at the latest LIST_WAIT_SECONDS
 *  (2.5 hours) after the bell of the day before, which is three hours before this. */
export const LISTED_BEFORE_OPEN = 12 * 3_600;
/** A token that has just joined the allow-list is given this long. */
const JOINING = 900;

export type SessionToken = {
  token: Address;
  ticker: string;
  dayId: number;
  openTs: number;
  closeTs: number;
  /** The bell of the session before: the day can be listed from then on. */
  prevCloseTs: number;
  earlyClose: boolean;
  /** Skipped by the guardian. */
  skipped: boolean;
  listed: boolean;
  /** The time of the token's earliest AssetSet. */
  since: number;
};

/** The listed tokens without a day in a session that opens soon or is open. An early close that no token has is left out on
 *  purpose (the keeper's LIST_EARLY_CLOSE), and so is everything while the guardian has paused listing. A day that waits for
 *  a dividend or split step is the matter of `multiplierPending` (steps.ts), and after the step the keeper gets a moment. */
export function unlistedSessions(
  rows: SessionToken[],
  paused: boolean,
  now: number,
  states: StepStates = new Map(),
  exDays: readonly steps.ExDay[] = steps.EX_DAYS,
  views: ReadonlyMap<Address, Address> = new Map(),
  lists: leftOut.LeftOutLists = {},
): Finding[] {
  if (paused) return [];
  const used = new Set(rows.filter((r) => r.listed).map((r) => r.dayId));
  return (
    rows
      .filter((r) => now >= r.openTs - LISTED_BEFORE_OPEN && now < r.closeTs)
      .filter((r) => !r.listed && !r.skipped && (!r.earlyClose || used.has(r.dayId)))
      // The keeper leaves these out on purpose.
      .filter((r) => !leftOut.leftOut(views.get(r.token) ?? r.token, r.dayId, lists))
      .filter(
        (r) => now - r.since >= JOINING && r.since < r.openTs - calendar.LISTING_ENDS_BEFORE_OPEN,
      )
      .filter((r) => {
        const state = states.get(r.token) ?? null;
        const since = now - Number(state?.effectiveAt ?? 0n);
        return !steps.heldForStep(r, state, exDays) && !(since >= 0 && since < JOINING);
      })
      .map((r) => ({
        code: "nextDayUnlisted",
        key: `nextDayUnlisted:${r.token}:${r.dayId}`,
        msg:
          now < r.openTs - calendar.LISTING_ENDS_BEFORE_OPEN
            ? "the next session opens in less than 12 hours and a listed token has no day in it"
            : "a listed token has no day in this session, and it can no longer be listed",
        detail: { token: r.token, ticker: r.ticker, dayId: r.dayId, openTs: r.openTs },
      }))
  );
}

/** A pause or a skipped day is a decision of the guardian, and the alert for missing markets rests meanwhile. So it is said as long
 *  as it lasts: one that was forgotten means a day without markets. */
export function pausedFindings(paused: boolean): Finding[] {
  if (!paused) return [];
  const msg = "the guardian has paused listing: no new markets until somebody resumes it";
  return [{ code: "listingPaused", key: "listingPaused", msg, detail: {} }];
}
/** Days that the guardian skipped and no list of ours has, from the time on at which a missing listing would be an alert. */
export function skippedDays(
  rows: SessionToken[],
  now: number,
  views: ReadonlyMap<Address, Address> = new Map(),
  lists: leftOut.LeftOutLists = {},
): Finding[] {
  return rows
    .filter((r) => r.skipped && !r.listed)
    .filter((r) => now >= r.openTs - LISTED_BEFORE_OPEN && now < r.closeTs)
    .filter((r) => !leftOut.leftOut(views.get(r.token) ?? r.token, r.dayId, lists))
    .map((r) => ({
      code: "daySkipped",
      key: `daySkipped:${r.token}:${r.dayId}`,
      msg: "the guardian has skipped the next session of a listed token, which has no market then",
      detail: { token: r.token, ticker: r.ticker, dayId: r.dayId, openTs: r.openTs },
    }));
}

async function sessionTokens(ix: IndexerCtx, now: number): Promise<SessionToken[]> {
  const rows = (await ix.db.execute(dsql`
    select a.token, a.ticker, c.day_id, c.early_close, (l.token is not null) as listed,
      extract(epoch from c.open_ts)::float8 as open, extract(epoch from c.close_ts)::float8 as close,
      (select extract(epoch from max(p.close_ts))::float8 from calendar_days p
       where p.onchain and p.day_id < c.day_id) as prev_close,
      exists (select 1 from jsonb_array_elements_text(c.skipped) x
              where lower(x) = '0x' || encode(a.token, 'hex')) as skipped,
      (select extract(epoch from min(e.ts))::float8 from config_events e
       where e.kind = 'AssetSet' and lower(e.args->>'token') = '0x' || encode(a.token, 'hex')) as since
    from calendar_days c cross join assets a
    left join listings l on l.token = a.token and l.day_id = c.day_id
    where a.listed and c.onchain and extract(epoch from c.close_ts) > ${now}
      and extract(epoch from c.open_ts) <= ${now + STEP_NOTICE}`)) as unknown as {
    token: Buffer;
    ticker: string;
    day_id: number;
    early_close: boolean;
    listed: boolean;
    open: number;
    close: number;
    prev_close: number | null;
    skipped: boolean;
    since: number | null;
  }[];
  return rows.map((r) => ({
    token: toAddress(r.token),
    ticker: r.ticker,
    dayId: r.day_id,
    openTs: r.open,
    closeTs: r.close,
    prevCloseTs: r.prev_close ?? 0,
    earlyClose: r.early_close,
    skipped: r.skipped,
    listed: r.listed,
    since: r.since ?? 0,
  }));
}

/** View → stock token, for the stocks whose address is a view. */
export async function viewsOf(ix: IndexerCtx): Promise<Map<Address, Address>> {
  const rows = (await ix.db.execute(
    dsql`select token, stock_token from assets where stock_token is not null`,
  )) as unknown as { token: Buffer; stock_token: Buffer }[];
  return new Map(rows.map((r) => [toAddress(r.token), toAddress(r.stock_token)]));
}

/** Two addresses of the same stock token, both listed for one day that is not over. */
async function listedTwice(ix: IndexerCtx, now: number): Promise<Finding[]> {
  const rows = (await ix.db.execute(dsql`
    select encode(coalesce(a.stock_token, a.token), 'hex') as stock, l.day_id,
      array_agg('0x' || encode(l.token, 'hex') order by l.token) as tokens
    from listings l join assets a on a.token = l.token
    where l.close_ts is null or extract(epoch from l.close_ts) > ${now - 86_400}
    group by 1, 2 having count(distinct l.token) > 1`)) as unknown as {
    stock: string;
    day_id: number;
    tokens: string[];
  }[];
  return rows.map((r) => ({
    code: "stockTwice",
    key: `stockTwice:${r.stock}:${r.day_id}`,
    msg: "one stock token has markets under two addresses for the same day",
    detail: { stockToken: `0x${r.stock}`, dayId: r.day_id, tokens: r.tokens },
  }));
}

async function listedAssets(ix: IndexerCtx): Promise<{ token: Address; ticker: string }[]> {
  const rows = (await ix.db.execute(
    dsql`select token, ticker from assets where listed order by ticker`,
  )) as unknown as { token: Buffer; ticker: string }[];
  return rows.map((r) => ({ token: toAddress(r.token), ticker: r.ticker }));
}

async function listingPaused(ix: IndexerCtx): Promise<boolean> {
  const [row] = (await ix.db.execute(dsql`
    select args->>'paused' as paused from config_events where kind = 'ListingPaused'
    order by block desc, log_index desc limit 1`)) as unknown as { paused: string }[];
  return row?.paused === "true";
}

export function nextListingJob(
  chain: Pick<MonitorChain, "heads" | "steps" | "stocks">,
  known?: readonly steps.ExDay[],
  checked?: readonly steps.StepCheck[],
  left?: leftOut.LeftOutLists,
): Job {
  return {
    name: "monitor.nextListing",
    everyMs: 60_000,
    async run(ix) {
      const views = await viewsOf(ix);
      const lists = left ?? leftOutOf(ix.chainId);
      const exDays = byView(known ?? steps.exDaysOf(ix.chainId), views);
      const checks = byView(checked ?? steps.stepChecksOf(ix.chainId), views);
      const cur = await getCursor(ix.db);
      const head = (chain.heads ? await chain.heads() : ix.heads).primary;
      // While the database is behind, a listing that it does not have says nothing.
      if (!cur || !(await inSync(ix, cur.block, head))) return;
      const now = (await ix.reader.block(cur.block)).timestamp;
      const run = new MonitorRun(ix);
      await run.load();
      const age = listAgeFindings(await listedAssets(ix), now, ix.chainId, checks);
      for (const code of ["stepListEnds", "stepListEnded"] as const)
        await run.raiseAndSettle(
          `${code}:`,
          age.filter((f) => f.code === code),
        );
      const rows = await sessionTokens(ix, now);
      const states = new Map<Address, steps.StepState | null>();
      let failure: unknown;
      for (const token of chain.steps ? new Set(rows.map((r) => r.token)) : [])
        try {
          states.set(token, (await chain.steps?.(token, cur.block)) ?? null);
        } catch (e) {
          states.set(token, null);
          failure ??= e;
        }
      const paused = await listingPaused(ix);
      await run.raiseAndSettle("listingPaused", pausedFindings(paused));
      await run.raiseAndSettle("daySkipped:", skippedDays(rows, now, views, lists));
      await run.raiseAndSettle(
        "nextDayUnlisted:",
        unlistedSessions(rows, paused, now, states, exDays, views, lists),
      );
      await run.raiseAndSettle("daySkipNeeded:", skipFindings(rows, views, now, lists));
      await run.raiseAndSettle(
        "leftOutOpen:",
        openQuestionFindings(await listedAssets(ix), now, lists),
      );
      // Both when they are entered and later: a view can be forged with the same code, and only the hub's table tells.
      // A read that fails leaves the alert as it is.
      const named = (await listedAssets(ix)).map((a) => ({ address: a.token, ticker: a.ticker }));
      try {
        const msg = await chain.stocks?.(named);
        await run.raiseAndSettle("stockMismatch", [
          msg ? { code: "stockMismatch", key: "stockMismatch", msg, detail: {} } : null,
        ]);
      } catch (e) {
        failure ??= e;
      }
      await run.raiseAndSettle("stockTwice:", await listedTwice(ix, now));
      const { findings, unmeasured } = stepFindings(rows, states, now, exDays);
      await run.raiseAndSettle("multiplierPending:", findings, unmeasured);
      // A token that keeps failing is an alert of its own (jobFailed).
      if (failure !== undefined) throw failure;
    },
  };
}
