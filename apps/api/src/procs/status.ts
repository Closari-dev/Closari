import { calendar, settlement } from "@closari/core";
import { getApiState, getState, schemaVersion, tsParam } from "@closari/db";
import { z } from "zod";
import { enc } from "../envelope.ts";
import { healthOf } from "../health.ts";
import { monitorRuns } from "../monitor-watch.ts";
import { RELAY_COUNTED } from "../trade/relay.ts";
import { stockAddresses } from "./encode.ts";
import { ok, proc } from "./registry.ts";

/** Settlement opens 5 minutes after the bell; two more are normal. */
const LATE_AFTER_S = settlement.SETTLE_DELAY + 120;
const LISTING_WAITS =
  "These days have no result yet. Until they have one, no stock's next day can be listed. A day that nobody can settle is void two hours after the bell, and the listing goes on after that by itself.";

/** Recently resolved alerts listed at most. */
export const RESOLVED_MAX = 200;

export const statusGet = proc({
  name: "status.get",
  kind: "query",
  method: "GET",
  path: "/status",
  cls: "read",
  description:
    'Health in one word ("ok", or what is wrong), indexer progress, open and recent alerts, settlement of the last 5 trading days (close round age at the bell, verification level, and whether it is final: a day is not final from the bell until it is settled, which opens 5 minutes later), USDC mode, relay state, geofence mode and build ids',
  input: z.object({}),
  async run(ctx) {
    const sql = ctx.deps.sql;
    const [cur] = await sql<{ block: string; ts: string | null }[]>`
      select c.block::text, bh.ts from indexer_cursor c left join block_hashes bh on bh.number = c.block where c.stream = 'main'`;
    const head = await ctx.deps.chain.head().catch(() => null);
    const heads = await getState<{ primary: number; secondary: number | null }>(
      sql,
      "indexer.heads",
    );
    type AlertRow = {
      key: string;
      code: string;
      severity: string;
      source: string;
      first_seen: string;
      last_seen: string;
      count: number;
      resolved_at: string | null;
    };
    // Open alerts are never cut: one row per key bounds them. Only the recently resolved ones are limited.
    const alerts = sql`(select key, code, severity, source, first_seen, last_seen, count, resolved_at from alerts
      union all select key, code, severity, source, first_seen, last_seen, count, resolved_at from api_alerts) a`;
    const open = await sql<AlertRow[]>`
      select * from ${alerts}
      where resolved_at is null order by first_seen desc, key`;
    const resolved = await sql<AlertRow[]>`
      select * from ${alerts}
      where resolved_at is not null and resolved_at > now() - interval '7 days'
      order by resolved_at desc, key limit ${RESOLVED_MAX}`;
    const cursorTs = enc.ts(cur?.ts);
    // Every token-day that is settled or whose close has passed, so that a day nobody settled is listed as not final
    // (settlement spec §11.7). Every healthy day is not final for at least 5 minutes after its bell. The clock is the indexed block's: an index that lags behind a bell cannot tell whether
    // that day is settled. A listing whose dayInfo could not be read has its close from the calendar.
    const settle = await sql<
      {
        token: Buffer;
        stock_token: Buffer | null;
        ticker: string | null;
        day_id: number;
        final: boolean;
        day_void: number;
        age: number | null;
        level: number | null;
        verify_ok: boolean | null;
        recompute_ok: boolean | null;
        trading: boolean;
        flags_read: boolean;
      }[]
    >`
      with days as (
        select token, day_id from settlements where kind = 0
        union
        select l.token, l.day_id from listings l left join calendar_days c on c.day_id = l.day_id
        where coalesce(l.close_ts, c.close_ts) <= ${tsParam(sql, cursorTs ?? ctx.deps.now())}
      )
      select d.token, a.stock_token, a.ticker, d.day_id, coalesce(s.final, false) as final, coalesce(s.day_void, 0) as day_void,
        (extract(epoch from l.close_ts) - extract(epoch from s.updated_at))::int as age,
        pb.level, pb.verify_ok, pb.recompute_ok,
        exists (select 1 from markets m where m.token = d.token and m.day_id = d.day_id and m.state = 0) as trading,
        (pb.bundle #>> '{verification,checks,archive.token}') is not null as flags_read
      from days d left join assets a on a.token = d.token
      left join settlements s on s.token = d.token and s.day_id = d.day_id and s.kind = 0
      left join listings l on l.token = d.token and l.day_id = d.day_id
      left join proof_bundles pb on pb.token = d.token and pb.day_id = d.day_id
      where d.day_id in (select distinct day_id from days order by day_id desc limit 5)
      order by d.day_id desc, a.ticker, d.token`;
    // A traded market without a result two minutes after settlement opened: no stock's next day can be listed until it has one.
    const at = tsParam(sql, cursorTs ?? ctx.deps.now());
    const waits = await sql<
      {
        token: Buffer;
        stock_token: Buffer | null;
        ticker: string | null;
        day_id: number;
        close: string;
      }[]
    >`
      select m.token, a.stock_token, a.ticker, m.day_id, min(m.close_ts) as close
      from markets m left join assets a on a.token = m.token
      where m.state = 0 and m.close_ts + ${LATE_AFTER_S} * interval '1 second' <= ${at}
        and exists (select 1 from trades t where t.market = m.address)
      group by m.token, a.stock_token, a.ticker, m.day_id order by m.day_id, a.ticker`;
    const usdg = await getApiState<{ mode: string; at: number; reason?: string }>(sql, "usdg.mode");
    const paused = (await getApiState<boolean>(sql, "relay.paused")) === true;
    const today = new Date(ctx.deps.now() * 1_000).toISOString().slice(0, 10);
    const [use] = await sql<{ n: string; gas: string }[]>`
      select count(*)::text as n, coalesce(sum(fee_wei), 0)::text as gas from relays
      where utc_day = ${today} and status in ${sql(RELAY_COUNTED)}`;
    const runs = await monitorRuns(sql);
    const age = (at: number | null) => (at === null ? null : Math.max(0, ctx.deps.now() - at));
    const cfg = ctx.deps.cfg;
    const cursorBlock = cur ? Number(cur.block) : null;
    const map = (a: AlertRow) => ({
      key: a.key,
      code: a.code,
      severity: a.severity,
      source: a.source,
      since: enc.ts(a.first_seen),
      lastSeen: enc.ts(a.last_seen),
      count: a.count,
      resolvedAt: enc.ts(a.resolved_at),
    });
    return ok(ctx, {
      // At the start of the body: some uptime providers read no further.
      health: healthOf({
        now: ctx.deps.now(),
        chainId: ctx.deps.chainId,
        headAt: head?.timestamp ?? null,
        indexedAt: cursorTs,
        runs,
        open,
      }),
      indexer: {
        cursor: cursorBlock,
        heads: { primary: heads?.primary ?? null, secondary: heads?.secondary ?? null },
        lagBlocks: head && cursorBlock !== null ? Number(head.number) - cursorBlock : null,
        lagSeconds: head && cursorTs !== null ? head.timestamp - cursorTs : null,
        lastReconcile: await getState<number>(sql, "indexer.lastReconcile"),
        lastMonitor: runs.checks,
        /** Seconds since the monitor's checks, and its watch of the timelock, last completed a run. */
        monitorAgeSeconds: age(runs.checks),
        timelockWatchAgeSeconds: age(runs.timelock),
        schemaVersion: await schemaVersion(sql),
        halted: await getState(sql, "indexer.halted"),
      },
      alerts: {
        open: open.map(map),
        resolved7d: resolved.map(map),
      },
      settlement: settle.map((s) => ({
        ...stockAddresses(s.token, s.stock_token),
        ticker: s.ticker,
        date: calendar.isoOf(s.day_id),
        final: s.final,
        dayVoid: settlement.voidReasonName(s.day_void),
        /** Seconds between the close round's write and the bell; null for a day that expired or is not final. */
        roundAgeAtBellSec: s.age,
        proofLevel: s.level,
        verifyOk: s.verify_ok,
        recomputeMatches: s.recompute_ok,
        /** Between settleClose and settleMarkets the close is final and its markets have no result yet. */
        marketsFinal: s.final && !s.trading,
        /** The check read the token's corporate-action and pause flags from the chain. Without it a void for either
         *  rests on the record's word. */
        flagsRead: s.flags_read,
      })),
      /** Only while a day without a result holds up the listing of every stock. */
      ...(waits.length > 0 && {
        listingWaits: {
          note: LISTING_WAITS,
          for: waits.map((w) => ({
            ...stockAddresses(w.token, w.stock_token),
            ticker: w.ticker,
            date: calendar.isoOf(w.day_id),
            /** From then on anybody can void the day, and Closari's keeper does. */
            voidFrom: (enc.ts(w.close) as number) + settlement.SETTLE_WINDOW + 1,
          })),
        },
      }),
      usdg: usdg ?? { mode: "unknown", at: null },
      relay: {
        enabled: cfg.relayEnabled && !!cfg.relayerPrivateKey,
        paused,
        today: { trades: Number(use?.n ?? 0), feeWei: use?.gas ?? "0" },
        caps: {
          perAccount: cfg.relayPerAccountDay,
          perConnection: cfg.relayPerConnectionDay,
          trades: cfg.relayDailyMax,
          gasWei: enc.big(cfg.relayDailyGasWei),
          maxGasPerTrade: enc.big(cfg.relayMaxGas),
        },
        /** The least cost of a relayed buy before its fee, in USDC base units. */
        minGross: enc.big(cfg.relayMinGross),
      },
      geofence: { mode: cfg.geofenceMode },
      builds: { indexer: await getState<string>(sql, "indexer.build"), api: ctx.deps.build },
    });
  },
});
