// Is the price oracle of a stock token paused while its markets are not settled? If it stays so until the settlement, the day
// is void at the average prices of the hour before the open, and trading has stopped, so a price that was pushed just before
// the pause stands. A guardian void soon after the pause pays the averages of the market's whole life instead.
import { settlement, steps } from "@closari/core";
import { getState, setState, toAddress } from "@closari/db";
import { byView } from "@closari/service";
import { sql as dsql } from "drizzle-orm";
import type { Address } from "viem";
import type { Finding, IndexerCtx, Job } from "../context.ts";
import { getCursor } from "../meta.ts";
import type { MonitorChain } from "./data.ts";
import { inSync, MonitorRun } from "./monitor.ts";
import { viewsOf } from "./next-listing.ts";

/** The longer the pause lasts, the more of the market's life has the pushed price: so soon the guardian should have voided. */
export const VOID_WITHIN = 3 * 3_600;

/** A stock's day with markets that have no result yet. */
export type OpenDay = {
  token: Address;
  ticker: string;
  dayId: number;
  createdTs: number;
  openTs: number;
  closeTs: number;
  /** The token's multiplier when the day was listed. */
  multiplier: bigint;
  markets: Address[];
};
/** `since`: when the monitor saw the pause for the earliest time; null: not paused. */
export type PauseState = { since: number | null; steps: steps.StepState };

/** The settlement's own order: a corporate action comes before a pause (SettlementOracle._corporateAction). */
function corporateAction(d: OpenDay, s: steps.StepState): boolean {
  if (s.uiMultiplier !== d.multiplier) return true;
  const at = Number(s.effectiveAt);
  return (
    s.newUIMultiplier !== d.multiplier && at >= d.createdTs && at <= d.closeTs + settlement.CA_AFTER
  );
}
const iso = (ts: number) => new Date(ts * 1_000).toISOString();

export function pauseFinding(
  d: OpenDay,
  p: PauseState,
  now: number,
  exDays: readonly steps.ExDay[] = steps.EX_DAYS,
): Finding | null {
  if (p.since === null) return null;
  const detail = {
    token: d.token,
    ticker: d.ticker,
    dayId: d.dayId,
    since: iso(p.since),
    markets: d.markets,
  };
  const key = `${d.token}:${d.dayId}`;
  const seen = `the price oracle of ${d.ticker}'s stock token is paused (seen since ${iso(p.since)})`;
  if (now >= d.openTs)
    return {
      code: "oraclePaused",
      key: `oraclePaused:${key}`,
      msg: `${seen}, and trading has ended: if it is still paused at the settlement, the day is void`,
      detail,
    };
  if (corporateAction(d, p.steps))
    return {
      code: "oraclePaused",
      key: `oraclePaused:${key}`,
      msg: `${seen}, and a dividend or split step has been applied: the day will be void for the step, so the guardian does not void it`,
      detail,
    };
  const voidBy = iso(Math.min(p.since + VOID_WITHIN, d.openTs));
  const step = steps.stepAhead(d, p.steps, exDays)
    ? " A step is expected for this day: look whether it has been applied before anything is signed."
    : "";
  return {
    code: "oraclePausedTrading",
    key: `oraclePausedTrading:${key}`,
    msg: `${seen} before the end of trading: void its ${d.markets.length === 1 ? "market" : `${d.markets.length} markets`} by ${voidBy}; the guardian can do so until ${iso(d.openTs)} (9:30 ET).${step}`,
    detail: { ...detail, voidBy, voidUntil: iso(d.openTs) },
  };
}

export async function openDays(ix: IndexerCtx, now: number): Promise<OpenDay[]> {
  const rows = (await ix.db.execute(dsql`
    select m.token, a.ticker, m.day_id, min(m.multiplier)::text as multiplier,
      extract(epoch from min(m.created_ts))::float8 as created,
      extract(epoch from min(m.open_ts))::float8 as open, extract(epoch from min(m.close_ts))::float8 as close,
      array_agg('0x' || encode(m.address, 'hex') order by m.slot) as markets
    from markets m join assets a on a.token = m.token
    where m.state = 0 and extract(epoch from m.close_ts) > ${now - settlement.SETTLE_WINDOW}
    group by m.token, a.ticker, m.day_id order by m.day_id, a.ticker`)) as unknown as {
    token: Buffer;
    ticker: string;
    day_id: number;
    multiplier: string;
    created: number;
    open: number;
    close: number;
    markets: Address[];
  }[];
  return rows.map((r) => ({
    token: toAddress(r.token),
    ticker: r.ticker,
    dayId: r.day_id,
    createdTs: r.created,
    openTs: r.open,
    closeTs: r.close,
    multiplier: BigInt(r.multiplier),
    markets: r.markets,
  }));
}

const sinceKey = (token: Address) => `indexer.oraclePausedSince:${token.toLowerCase()}`;

export function pausesJob(
  chain: Pick<MonitorChain, "heads" | "steps" | "oraclePaused">,
  known?: readonly steps.ExDay[],
): Job {
  return {
    name: "monitor.pauses",
    everyMs: 60_000,
    async run(ix) {
      if (!chain.oraclePaused || !chain.steps) return;
      const exDays = byView(known ?? steps.exDaysOf(ix.chainId), await viewsOf(ix));
      const cur = await getCursor(ix.db);
      const head = (chain.heads ? await chain.heads() : ix.heads).primary;
      if (!cur || !(await inSync(ix, cur.block, head))) return;
      const now = (await ix.reader.block(cur.block)).timestamp;
      const run = new MonitorRun(ix);
      await run.load();
      const findings: (Finding | null)[] = [];
      const unmeasured: string[] = [];
      const states = new Map<Address, PauseState | null>();
      let failure: unknown;
      for (const d of await openDays(ix, now)) {
        if (!states.has(d.token))
          try {
            const paused = await chain.oraclePaused(d.token, cur.block);
            const known = await getState<number | null>(ix.sql, sinceKey(d.token));
            // Kept in the database: a restart does not start the three hours again.
            const since = paused ? (known ?? now) : null;
            if (since !== (known ?? null)) await setState(ix.sql, sinceKey(d.token), since);
            states.set(d.token, { since, steps: await chain.steps(d.token, cur.block) });
          } catch (e) {
            states.set(d.token, null);
            failure ??= e;
          }
        const state = states.get(d.token);
        if (state) findings.push(pauseFinding(d, state, now, exDays));
        else
          for (const code of ["oraclePausedTrading", "oraclePaused"])
            unmeasured.push(`${code}:${d.token}:${d.dayId}`);
      }
      for (const code of ["oraclePausedTrading", "oraclePaused"] as const)
        await run.raiseAndSettle(
          `${code}:`,
          findings.filter((f) => f?.code === code),
          unmeasured,
        );
      // A token that keeps failing is an alert of its own (jobFailed).
      if (failure !== undefined) throw failure;
    },
  };
}
