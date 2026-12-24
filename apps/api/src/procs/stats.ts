import { calendar, KILL_CRITERIA, THRESHOLDS_NOTE, type Threshold } from "@closari/core";
import { getState } from "@closari/db";
import { z } from "zod";
import { ok, proc } from "./registry.ts";

const { thresholds: THRESHOLDS, activeMarket, safetyStops } = KILL_CRITERIA;
const { dayVoids, voidLoss } = safetyStops;

const ET = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
export const etDate = (unixSeconds: number): string => ET.format(new Date(unixSeconds * 1_000));

type ThresholdState = Threshold & {
  date: string | null;
  status: "PRE_LAUNCH" | "PENDING" | "PASS" | "MISS";
  valueAtDate: string | null;
};
/** Each threshold with its date and what was reached by then. `base`: the launch day; `launched`: whether it is set. */
export function thresholdStates(
  list: readonly Threshold[],
  o: {
    launched: boolean;
    base: number;
    today: number;
    upTo: (lastDay: number) => Promise<{ wallets: number; volume: bigint }>;
    avg7: (lastDay: number) => number;
  },
): Promise<ThresholdState[]> {
  return Promise.all(
    list.map(async (t): Promise<ThresholdState> => {
      const day = o.base + t.offsetDays;
      if (!o.launched) return { ...t, date: null, status: "PRE_LAUNCH", valueAtDate: null };
      const date = calendar.isoOf(day);
      if (o.today < day) return { ...t, date, status: "PENDING", valueAtDate: null };
      const at = await o.upTo(day);
      const [value, pass] =
        t.metric === "uniqueWallets"
          ? [at.wallets, at.wallets >= t.threshold]
          : t.metric === "cumulativeVolume"
            ? [at.volume, at.volume >= BigInt(t.threshold)]
            : [o.avg7(day), o.avg7(day) >= t.threshold];
      return { ...t, date, status: pass ? "PASS" : "MISS", valueAtDate: String(value) };
    }),
  );
}

export const statsGet = proc({
  name: "stats.get",
  kind: "query",
  method: "GET",
  path: "/stats",
  cls: "read",
  description:
    "Launch metrics by ET trading day: unique trading wallets, cumulative volume, active markets and the safety-stop measures",
  input: z.object({}),
  async run(ctx) {
    const sql = ctx.deps.sql;
    const launch = await getState<string | null>(sql, "launchDate");
    const [first] = await sql<{ d: number | null }[]>`select min(day_id) as d from markets`;
    const base = launch ? calendar.dayIdOf(launch) : (first?.d ?? 0);
    // The ET trading date of now (not the UTC date): the metrics are by ET trading day.
    const todayId = calendar.dayIdOf(etDate(ctx.deps.now()));
    const upTo = async (lastDay: number) => {
      const [r] = await sql<{ wallets: string; volume: string }[]>`
        select count(distinct t.owner)::text as wallets, coalesce(sum(t.gross), 0)::text as volume
        from trades t join markets m on m.address = t.market where m.day_id >= ${base} and m.day_id <= ${lastDay}`;
      return { wallets: Number(r?.wallets ?? 0), volume: BigInt(r?.volume ?? "0") };
    };
    const perDay = await sql<{ day_id: number; active: string }[]>`
      select day_id, count(*) filter (where n >= ${activeMarket.minTrades} or gross >= ${activeMarket.minGross})::text as active from (
        select m.day_id, m.address, count(t.*) as n, coalesce(sum(t.gross), 0) as gross
        from markets m left join trades t on t.market = m.address where m.day_id >= ${base} group by m.day_id, m.address) x
      group by day_id order by day_id`;
    const avg7 = (lastDay: number) => {
      const w = perDay.filter((d) => d.day_id <= lastDay).slice(-7);
      return w.length ? w.reduce((s, d) => s + Number(d.active), 0) / w.length : 0;
    };
    // day_void is the stock's day: a tie voids a market and leaves it 0.
    const voids = await sql<{ day_id: number; finals: string; voided: string }[]>`
      select day_id, count(*) filter (where final)::text as finals, count(*) filter (where final and day_void <> 0)::text as voided
      from settlements where kind = 0 and day_id >= ${base} group by day_id order by day_id`;
    const loss = await sql<{ day_id: number; budget: string; returned: string }[]>`
      select day_id, coalesce(sum(budget) filter (where state = 2 and swept), 0)::text as budget,
             coalesce(sum(swept_to_pool) filter (where state = 2 and swept), 0)::text as returned
      from markets where day_id >= ${base} group by day_id order by day_id`;
    const counts = await sql<{ code: string; n: string }[]>`
      select code, coalesce(sum(count), 0)::text as n from alerts where code in ('i1', 'i2', 'lateTrade') group by code`;
    const [mism] = await sql<
      { n: string }[]
    >`select count(*)::text as n from proof_bundles where not recompute_ok`;
    const rate = (v: string, f: string) => (Number(f) ? Number(v) / Number(f) : 0);
    const windows = loss
      .map((_, i) => loss.slice(i, i + voidLoss.days))
      .filter((w) => w.length === voidLoss.days || loss.length < voidLoss.days)
      .map((w) => {
        const budget = w.reduce((s, x) => s + BigInt(x.budget), 0n);
        const lost = w.reduce((s, x) => s + BigInt(x.budget) - BigInt(x.returned), 0n);
        return {
          from: calendar.isoOf(w[0]?.day_id ?? base),
          budget: budget.toString(),
          loss: lost.toString(),
          over25: budget > 0n && lost * 100n > budget * BigInt(voidLoss.abovePct),
        };
      });
    const now = await upTo(todayId);
    const value = {
      uniqueWallets: now.wallets,
      cumulativeVolume: now.volume.toString(),
      activeMarkets7dAvg: avg7(todayId),
    };
    const thresholds = await thresholdStates(THRESHOLDS, {
      launched: !!launch,
      base,
      today: todayId,
      upTo,
      avg7,
    });
    return ok(ctx, {
      phase: launch ? "launched" : "pre-launch",
      from: calendar.isoOf(base),
      value,
      thresholds,
      /** Why there are none; null when there are. */
      thresholdsNote: thresholds.length ? null : THRESHOLDS_NOTE,
      activeMarketsByDay: perDay.map((d) => ({
        date: calendar.isoOf(d.day_id),
        active: Number(d.active),
      })),
      safety: {
        dayVoidRate: voids.map((d) => ({
          date: calendar.isoOf(d.day_id),
          rate: rate(d.voided, d.finals),
        })),
        threeDayRule:
          voids.length >= dayVoids.days &&
          voids
            .slice(-dayVoids.days)
            .every((d) => rate(d.voided, d.finals) > dayVoids.abovePct / 100),
        voidLossWindows: windows,
        alerts: Object.fromEntries(counts.map((c) => [c.code, Number(c.n)])),
        recomputeMismatches: Number(mism?.n ?? 0),
      },
    });
  },
});
