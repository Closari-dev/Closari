// Every pause and every change of the multiplier of a stock between a day's listing and its settlement, from the events. The
// contracts read both only in the call that settles: a change that was undone before leaves no trace there, while the round
// with the closing price can carry it. So a read now and then is not enough, and a day that has settled is searched to its end.
import { getState, setState, toAddress } from "@closari/db";
import { mapLimit, STOCK_EVENTS } from "@closari/service";
import { sql as dsql } from "drizzle-orm";
import { type Address, formatUnits, getAddress, type Log, parseEventLogs } from "viem";
import type { Finding, IndexerCtx, Job } from "../context.ts";
import type { MonitorChain } from "./data.ts";
import { MonitorRun } from "./monitor.ts";

const STATE = "indexer.stockTouches";
/** So long after the close a day is still searched, for the case that the indexer stood still. */
const SEARCH_S = 7 * 86_400;
/** So long after the close the alert of a settled day stays open. */
const SHOW_S = 86_400;
/** Requests of one run, so that a long standstill does not hold up the other jobs. */
const PAGES = 40;

export type TouchDay = {
  token: Address;
  stockToken: Address;
  ticker: string;
  dayId: number;
  openTs: number;
  closeTs: number;
  /** Where the day was listed. */
  block: number;
  logIndex: number;
  /** The last of its results; null: not settled. */
  finalBlock: number | null;
  markets: Address[];
};
export type Touch = { tx: string; block: number; at: number; what: string };
/** How far each day has been searched, and what was found. */
type State = Record<string, { to: number; touches: Touch[] }>;

const dayKey = (d: Pick<TouchDay, "token" | "dayId">) => `${d.token}:${d.dayId}`;
const iso = (ts: number) => new Date(ts * 1_000).toISOString();
const text = (m: bigint) => formatUnits(m, 18);

/** What one transaction did to the stock token, in words. The token tells a change of the multiplier in two events. */
export function touchText(logs: readonly Log[], time: number): string {
  const parsed = parseEventLogs({ abi: STOCK_EVENTS, logs: [...logs], strict: true });
  const full = parsed.some((l) => l.eventName === "UIMultiplierUpdated");
  const said: string[] = [];
  for (const l of parsed)
    if (l.eventName === "OraclePausedSet")
      said.push(l.args.paused ? "its price was paused" : "the pause of its price ended");
    else if (l.eventName === "UIMultiplierUpdated") {
      const at = Number(l.args.at);
      said.push(
        `its multiplier was set from ${text(l.args.oldMultiplier)} to ${text(l.args.newMultiplier)}${at > time ? `, to apply from ${iso(at)}` : ""}`,
      );
    } else if (!full) said.push(`its multiplier was set to ${text(l.args.newMultiplier)}`);
  return said.join(", and ");
}

export function touchFinding(d: TouchDay, t: Touch, now: number): Finding {
  const unseen = "If this is undone before the settlement, our contracts do not see it.";
  const next =
    d.finalBlock !== null
      ? "The day is settled: look whether the round with the closing price carries the change."
      : now < d.openTs
        ? `${unseen} The guardian can void the day's markets until ${iso(d.openTs)} (9:30 ET).`
        : `${unseen} Trading has ended, so the guardian can no longer void the day.`;
  return {
    code: "stockTouched",
    key: `stockTouched:${dayKey(d)}:${t.tx}`,
    msg: `${d.ticker}'s stock token was changed between a day's listing and its settlement: at ${iso(t.at)} ${t.what}. ${next}`,
    detail: {
      token: d.token,
      stockToken: d.stockToken,
      ticker: d.ticker,
      dayId: d.dayId,
      tx: t.tx,
      block: t.block,
      markets: d.markets,
    },
  };
}

async function touchDays(ix: IndexerCtx, now: number): Promise<TouchDay[]> {
  const rows = (await ix.db.execute(dsql`
    select m.token, coalesce(a.stock_token, m.token) as stock_token, a.ticker, m.day_id,
      extract(epoch from min(m.open_ts))::float8 as open, extract(epoch from min(m.close_ts))::float8 as close,
      min(m.block)::float8 as block, min(m.log_index)::float8 as log_index,
      case when bool_and(m.state <> 0) then max(m.final_block)::float8 end as final_block,
      array_agg('0x' || encode(m.address, 'hex') order by m.slot) as markets
    from markets m join assets a on a.token = m.token
    where m.state = 0 or extract(epoch from m.close_ts) > ${now - SEARCH_S}
    group by m.token, a.stock_token, a.ticker, m.day_id
    order by m.day_id, a.ticker`)) as unknown as {
    token: Buffer;
    stock_token: Buffer;
    ticker: string;
    day_id: number;
    open: number;
    close: number;
    block: number;
    log_index: number;
    final_block: number | null;
    markets: Address[];
  }[];
  return rows.map((r) => ({
    token: toAddress(r.token),
    stockToken: toAddress(r.stock_token),
    ticker: r.ticker,
    dayId: r.day_id,
    openTs: r.open,
    closeTs: r.close,
    block: r.block,
    logIndex: r.log_index,
    finalBlock: r.final_block,
    markets: r.markets,
  }));
}

export function stockTouchesJob(
  chain: Pick<MonitorChain, "heads" | "stockLogs" | "registryOf">,
): Job {
  const registries = new Map<Address, Address | null>();
  return {
    name: "monitor.stockTouches",
    everyMs: 30_000,
    async run(ix: IndexerCtx) {
      const { stockLogs, registryOf } = chain;
      if (!stockLogs || !registryOf) return;
      // Not the indexer's cursor: while it lags, the days that it knows are watched all the same.
      const heads = chain.heads ? await chain.heads() : ix.heads;
      const to = Number(heads.primary) - ix.cfg.confirmations;
      if (to <= 0) return;
      const now = (await ix.reader.block(BigInt(to))).timestamp;
      const days = await touchDays(ix, now);
      const old = (await getState<State>(ix.sql, STATE)) ?? {};
      const state: State = {};
      for (const d of days) state[dayKey(d)] = old[dayKey(d)] ?? { to: d.block - 1, touches: [] };
      const of = (d: TouchDay) => state[dayKey(d)] as State[string];
      const endOf = (d: TouchDay) => Math.min(to, d.finalBlock ?? to);

      const run = new MonitorRun(ix);
      await run.load();
      const tell = () =>
        run.raiseAndSettle(
          "stockTouched:",
          days
            .filter((d) => d.finalBlock === null || now < d.closeTs + SHOW_S)
            .flatMap((d) =>
              of(d)
                // A settlement that the indexer had not seen yet when the change was found.
                .touches.filter((t) => t.block <= (d.finalBlock ?? t.block))
                .map((t) => touchFinding(d, t, now)),
            ),
        );
      // Also before the reads, which can fail: what is known stays told, and what is over ends.
      await tell();
      for (let page = 0; page < PAGES; page++) {
        const due = days.filter((d) => of(d).to < endOf(d));
        if (due.length === 0) break;
        const from = Math.min(...due.map((d) => of(d).to + 1));
        const end = Math.min(from + Number(ix.cfg.logSpanMax) - 1, Math.max(...due.map(endOf)));
        const addresses = new Set<Address>();
        for (const d of due) {
          let registry = registries.get(d.token);
          if (registry === undefined) {
            registry = await registryOf(d.token);
            registries.set(d.token, registry);
          }
          addresses.add(d.stockToken);
          if (registry) addresses.add(registry);
        }
        const all = [...addresses];
        const parts: Address[][] = [];
        for (let i = 0; i < all.length; i += ix.cfg.logAddressesMax)
          parts.push(all.slice(i, i + ix.cfg.logAddressesMax));
        const logs = (await mapLimit(parts, 2, (p) => stockLogs(p, from, end))).flat();
        const events = parseEventLogs({ abi: STOCK_EVENTS, logs, strict: true });
        for (const d of due) {
          const s = of(d);
          const its = events.filter((l) => {
            const block = Number(l.blockNumber);
            if (block <= s.to || block > endOf(d)) return false;
            if (block === d.block && Number(l.logIndex) < d.logIndex) return false;
            return l.eventName === "OraclePausedSet"
              ? getAddress(l.address) === registries.get(d.token) &&
                  getAddress(l.args.token) === d.stockToken
              : getAddress(l.address) === d.stockToken;
          });
          for (const tx of new Set(its.map((l) => l.transactionHash))) {
            const same = its.filter((l) => l.transactionHash === tx);
            const block = Number(same[0]?.blockNumber);
            const at = (await ix.reader.block(BigInt(block))).timestamp;
            s.touches.push({ tx: String(tx), block, at, what: touchText(same, at) });
          }
          s.to = Math.max(s.to, Math.min(end, endOf(d)));
        }
        // Told before it is kept: a run that fails between the two finds the change again.
        await tell();
        await setState(ix.sql, STATE, state);
      }
    },
  };
}
