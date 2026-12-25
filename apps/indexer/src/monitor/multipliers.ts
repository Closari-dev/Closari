// Has the multiplier of a listed stock token changed? A step that nobody announced can come in the middle of a session (NVDAc on
// Base, 2026-12-23), so it is read again and again. What such a day pays is the contracts' matter: this only says what happened.
import { calendar, leftOut } from "@closari/core";
import { getState, setState, toAddress } from "@closari/db";
import { changeBps, leftOutOf } from "@closari/service";
import { sql as dsql } from "drizzle-orm";
import { type Address, formatUnits } from "viem";
import type { Finding, IndexerCtx, Job } from "../context.ts";
import { getCursor } from "../meta.ts";
import type { MonitorChain } from "./data.ts";
import { inSync, MonitorRun } from "./monitor.ts";
import { type OpenDay, openDays } from "./pauses.ts";

const text = (m: bigint) => formatUnits(m, 18);
const key = (token: Address) => `indexer.multiplier:${token.toLowerCase()}`;
const pauseKey = (token: Address) => `indexer.paused:${token.toLowerCase()}`;
type Stock = { token: Address; ticker: string };

/** One alert for each unsettled day that was listed with another multiplier, until it is settled; and one line for a change
 *  with no such day. `before`: the multiplier of the run before; null: there was none. */
export function multiplierFindings(
  s: Stock,
  now: bigint,
  before: bigint | null,
  days: readonly Pick<OpenDay, "token" | "dayId" | "multiplier" | "markets" | "openTs">[],
  time: number,
): Finding[] {
  const about = (from: bigint) => ({
    token: s.token,
    ticker: s.ticker,
    from: text(from),
    to: text(now),
    changeBps: changeBps(from, now),
  });
  const stale = days.filter((d) => d.token === s.token && d.multiplier !== now);
  if (stale.length > 0)
    return stale.map((d) => ({
      code: "multiplierChanged",
      key: `multiplierChanged:${s.token}:${d.dayId}`,
      msg: `the multiplier of ${s.ticker}'s stock token is not the one with which this unsettled day was listed; ${time < d.openTs ? "the market's trading time is not over" : "its trading has ended"}`,
      detail: { ...about(d.multiplier), dayId: d.dayId, markets: d.markets },
    }));
  if (before === null || before === now) return [];
  return [
    {
      code: "multiplierStep",
      key: `multiplierStep:${s.token}:${now}`,
      msg: `the multiplier of ${s.ticker}'s stock token has changed; no unsettled day was listed before the change`,
      detail: about(before),
      once: true,
    },
  ];
}

/** The trading day of a moment, as a date in New York. */
const dateOf = (time: number) =>
  new Date(time * 1_000).toLocaleDateString("en-CA", { timeZone: "America/New_York" });

/** A step or a pause that came on a day that is not on core's list: then the list lacks something, and the next such day would be
 *  listed too. */
export function missingFinding(
  s: Stock & { stockToken: Address },
  what: "multiplier" | "pause",
  time: number,
  lists: leftOut.LeftOutLists,
): Finding | null {
  const day = dateOf(time);
  if (leftOut.leftOut(s.stockToken, calendar.dayIdOf(day), lists)) return null;
  return {
    code: "leftOutIncomplete",
    key: `leftOutIncomplete:${s.token}:${what}:${day}`,
    msg:
      what === "multiplier"
        ? `the multiplier of ${s.ticker}'s stock token changed on ${day}, which is not on the list of days that are left out`
        : `the price of ${s.ticker}'s stock token was paused on ${day}, which is not on the list of days that are left out`,
    detail: { token: s.token, stockToken: s.stockToken, ticker: s.ticker, day, what },
    once: true,
  };
}

export function multipliersJob(
  chain: Pick<MonitorChain, "heads" | "steps" | "oraclePaused">,
  left?: leftOut.LeftOutLists,
): Job {
  return {
    name: "monitor.multipliers",
    everyMs: 30_000,
    async run(ix: IndexerCtx) {
      if (!chain.steps) return;
      const cur = await getCursor(ix.db);
      const head = (chain.heads ? await chain.heads() : ix.heads).primary;
      if (!cur || !(await inSync(ix, cur.block, head))) return;
      const time = (await ix.reader.block(cur.block)).timestamp;
      const run = new MonitorRun(ix);
      await run.load();
      const rows = (await ix.db.execute(dsql`
        select token, stock_token, ticker from assets where listed
        or token in (select token from markets where state = 0) order by ticker`)) as unknown as {
        token: Buffer;
        stock_token: Buffer | null;
        ticker: string;
      }[];
      const days = await openDays(ix, time);
      const lists = left ?? leftOutOf(ix.chainId);
      const missing: (Finding | null)[] = [];
      const paused: [Address, boolean][] = [];
      const findings: Finding[] = [];
      const unmeasured: string[] = [];
      const seen: [Address, bigint][] = [];
      let failure: unknown;
      for (const s of rows.map((r) => ({
        token: toAddress(r.token),
        stockToken: toAddress(r.stock_token ?? r.token),
        ticker: r.ticker,
      })))
        try {
          const { uiMultiplier } = await chain.steps(s.token, cur.block);
          const before = await getState<string | null>(ix.sql, key(s.token));
          findings.push(
            ...multiplierFindings(s, uiMultiplier, before ? BigInt(before) : null, days, time),
          );
          if (before !== String(uiMultiplier)) {
            seen.push([s.token, uiMultiplier]);
            if (before) missing.push(missingFinding(s, "multiplier", time, lists));
          }
          if (chain.oraclePaused) {
            const is = await chain.oraclePaused(s.token, cur.block);
            const was = await getState<boolean>(ix.sql, pauseKey(s.token));
            if (is !== (was ?? false)) paused.push([s.token, is]);
            if (is && !was) missing.push(missingFinding(s, "pause", time, lists));
          }
        } catch (e) {
          // A token that does not answer ends no alert.
          for (const d of days)
            if (d.token === s.token) unmeasured.push(`multiplierChanged:${s.token}:${d.dayId}`);
          failure ??= e;
        }
      for (const f of findings) if (f.code === "multiplierStep") await run.raise(f);
      for (const f of missing) if (f) await run.raise(f);
      await run.raiseAndSettle(
        "multiplierChanged:",
        findings.filter((f) => f.code === "multiplierChanged"),
        unmeasured,
      );
      // Only now: a run that fails before its alert is told finds the change again.
      for (const [token, m] of seen) await setState(ix.sql, key(token), String(m));
      for (const [token, is] of paused) await setState(ix.sql, pauseKey(token), is);
      if (failure !== undefined) throw failure;
    },
  };
}
