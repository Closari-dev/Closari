import { calendar, settlement } from "@closari/core";
import { getState, schemaVersion, toAddress } from "@closari/db";
import { z } from "zod";
import { enc } from "../envelope.ts";
import { RELAY_COUNTED } from "../trade/relay.ts";
import { ok, proc } from "./registry.ts";

/** Recently resolved alerts listed at most. */
export const RESOLVED_MAX = 200;

export const statusGet = proc({
  name: "status.get",
  kind: "query",
  method: "GET",
  path: "/status",
  cls: "read",
  description:
    "Indexer progress, open and recent alerts, settlement of the last 5 trading days (close round age at the bell, verification level), USDG mode, relay state, geofence mode and build ids",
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
    const open = await sql<AlertRow[]>`
      select key, code, severity, source, first_seen, last_seen, count, resolved_at from alerts
      where resolved_at is null order by first_seen desc, key`;
    const resolved = await sql<AlertRow[]>`
      select key, code, severity, source, first_seen, last_seen, count, resolved_at from alerts
      where resolved_at is not null and resolved_at > now() - interval '7 days'
      order by resolved_at desc, key limit ${RESOLVED_MAX}`;
    const days = await sql<
      { day_id: number }[]
    >`select distinct day_id from settlements where kind = 0 order by day_id desc limit 5`;
    const settle = days.length
      ? await sql<
          {
            token: Buffer;
            ticker: string | null;
            day_id: number;
            final: boolean;
            day_void: number;
            age: number | null;
            level: number | null;
            verify_ok: boolean | null;
            recompute_ok: boolean | null;
          }[]
        >`
          select s.token, a.ticker, s.day_id, s.final, s.day_void,
            (extract(epoch from l.close_ts) - extract(epoch from s.updated_at))::int as age,
            pb.level, pb.verify_ok, pb.recompute_ok
          from settlements s left join assets a on a.token = s.token
          left join listings l on l.token = s.token and l.day_id = s.day_id
          left join proof_bundles pb on pb.token = s.token and pb.day_id = s.day_id
          where s.kind = 0 and s.day_id in ${sql(days.map((d) => d.day_id))} order by s.day_id desc, a.ticker`
      : [];
    const usdg = await getState<{ mode: string; at: number; reason?: string }>(sql, "usdg.mode");
    const paused = (await getState<boolean>(sql, "relay.paused")) === true;
    const today = new Date(ctx.deps.now() * 1_000).toISOString().slice(0, 10);
    const [use] = await sql<{ n: string; gas: string }[]>`
      select count(*)::text as n, coalesce(sum(fee_wei), 0)::text as gas from relays
      where utc_day = ${today} and status in ${sql(RELAY_COUNTED)}`;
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
    const cursorTs = enc.ts(cur?.ts);
    return ok(ctx, {
      indexer: {
        cursor: cursorBlock,
        heads: { primary: heads?.primary ?? null, secondary: heads?.secondary ?? null },
        lagBlocks: head && cursorBlock !== null ? Number(head.number) - cursorBlock : null,
        lagSeconds: head && cursorTs !== null ? head.timestamp - cursorTs : null,
        lastReconcile: await getState<number>(sql, "indexer.lastReconcile"),
        lastMonitor: await getState<number>(sql, "indexer.lastMonitor"),
        schemaVersion: await schemaVersion(sql),
        halted: await getState(sql, "indexer.halted"),
      },
      alerts: {
        open: open.map(map),
        resolved7d: resolved.map(map),
      },
      settlement: settle.map((s) => ({
        token: toAddress(s.token),
        ticker: s.ticker,
        date: calendar.isoOf(s.day_id),
        final: s.final,
        dayVoid: settlement.voidReasonName(s.day_void),
        /** Seconds between the close round's write and the bell; null for a day that expired. */
        roundAgeAtBellSec: s.age,
        proofLevel: s.level,
        verifyOk: s.verify_ok,
        recomputeMatches: s.recompute_ok,
      })),
      usdg: usdg ?? { mode: "unknown", at: null },
      relay: {
        enabled: cfg.relayEnabled && !!cfg.relayerPrivateKey,
        paused,
        today: { trades: Number(use?.n ?? 0), feeWei: use?.gas ?? "0" },
        caps: {
          perAccount: cfg.relayPerAccountDay,
          trades: cfg.relayDailyMax,
          gasWei: enc.big(cfg.relayDailyGasWei),
          maxGasPerTrade: enc.big(cfg.relayMaxGas),
        },
      },
      geofence: { mode: cfg.geofenceMode },
      builds: { indexer: await getState<string>(sql, "indexer.build"), api: ctx.deps.build },
    });
  },
});
