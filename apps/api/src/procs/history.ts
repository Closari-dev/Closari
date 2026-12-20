import { tsParam } from "@closari/db";
import { z } from "zod";
import { enc } from "../envelope.ts";
import { ApiError } from "../errors.ts";
import { ok, proc } from "./registry.ts";
import { MAX_TS, zAddress } from "./schemas.ts";

const SECONDS = { "1m": 60, "5m": 300, "15m": 900, "1h": 3_600, "1d": 86_400 } as const;
export const MAX_POINTS = 2_000;
const b = (a: string) => Buffer.from(a.slice(2), "hex");

type Bucket = {
  t: string;
  outcome: number;
  open: string;
  high: string;
  low: string;
  close: string;
};

export const marketsHistory = proc({
  name: "markets.history",
  kind: "query",
  method: "GET",
  path: "/markets/:address/history",
  cls: "read",
  description:
    "Price series per outcome: every trade, or 1m, 5m, 15m, 1h and 1d buckets, at most 2,000 points",
  input: z.object({
    address: zAddress,
    interval: z
      .enum(["trade", "1m", "5m", "15m", "1h", "1d"])
      .default("1m")
      .describe("trade, 1m, 5m, 15m, 1h or 1d"),
    from: z.coerce.number().int().min(0).max(MAX_TS).optional().describe("Start, unix seconds"),
    to: z.coerce.number().int().min(0).max(MAX_TS).optional().describe("End, unix seconds"),
  }),
  async run(ctx, i) {
    const sql = ctx.deps.sql;
    const [m] = await sql<
      { n: number; created: string }[]
    >`select n, created_ts as created from markets where address = ${b(i.address)}`;
    if (!m) throw new ApiError("NOT_FOUND", { market: i.address });
    const to = i.to ?? ctx.deps.now();
    const step = i.interval === "trade" ? 0 : SECONDS[i.interval];
    const from = i.from ?? (step ? to - step * MAX_POINTS : (enc.ts(m.created) as number));
    if (i.interval === "trade") {
      const rows = await sql<
        { t: string; block: string; tx: Buffer; log_index: number; outcome: number; p: string }[]
      >`
        select extract(epoch from ts)::bigint::text as t, block::text, trade_tx as tx, log_index, outcome, price_wad::text as p
        from price_points
        where market = ${b(i.address)} and ts >= ${tsParam(sql, from)} and ts <= ${tsParam(sql, to)}
        order by block, log_index, outcome limit ${(MAX_POINTS + 1) * m.n}`;
      const points: {
        ts: number;
        block: number;
        tx: string;
        logIndex: number;
        pricesWad: string[];
      }[] = [];
      for (const r of rows) {
        const last = points.at(-1);
        const tx = `0x${r.tx.toString("hex")}`;
        if (!last || last.tx !== tx || last.logIndex !== r.log_index)
          points.push({
            ts: Number(r.t),
            block: Number(r.block),
            tx,
            logIndex: r.log_index,
            pricesWad: [],
          });
        (points.at(-1) as { pricesWad: string[] }).pricesWad[r.outcome] = r.p;
      }
      return ok(ctx, {
        interval: i.interval,
        outcomes: m.n,
        from,
        to,
        truncated: points.length > MAX_POINTS,
        points: points.slice(0, MAX_POINTS),
      });
    }
    const rows =
      i.interval === "1m"
        ? await sql<Bucket[]>`
            select extract(epoch from bucket)::bigint::text as t, outcome, open::text, high::text, low::text, close::text
            from price_1m
            where market = ${b(i.address)} and bucket >= ${tsParam(sql, from)} and bucket < ${tsParam(sql, to)}
            order by bucket, outcome limit ${(MAX_POINTS + 1) * m.n}`
        : await sql<Bucket[]>`
            select extract(epoch from time_bucket(${`${step} seconds`}::interval, bucket))::bigint::text as t, outcome,
                   first(open, bucket)::text as open, max(high)::text as high, min(low)::text as low, last(close, bucket)::text as close
            from price_1m
            where market = ${b(i.address)} and bucket >= ${tsParam(sql, from)} and bucket < ${tsParam(sql, to)}
            group by 1, outcome order by 1, outcome limit ${(MAX_POINTS + 1) * m.n}`;
    const points: { ts: number; open: string[]; high: string[]; low: string[]; close: string[] }[] =
      [];
    for (const r of rows) {
      if (points.at(-1)?.ts !== Number(r.t))
        points.push({ ts: Number(r.t), open: [], high: [], low: [], close: [] });
      const p = points.at(-1) as (typeof points)[number];
      p.open[r.outcome] = r.open;
      p.high[r.outcome] = r.high;
      p.low[r.outcome] = r.low;
      p.close[r.outcome] = r.close;
    }
    return ok(ctx, {
      interval: i.interval,
      outcomes: m.n,
      from,
      to,
      truncated: points.length > MAX_POINTS,
      points: points.slice(0, MAX_POINTS),
    });
  },
});
