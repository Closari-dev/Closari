import { calendar } from "@closari/core";
import { tsParam } from "@closari/db";
import { z } from "zod";
import { enc } from "../envelope.ts";
import { ok, proc } from "./registry.ts";

const E6 = 1_000_000n;
const DAY = 86_400;
type Snap = { nav_instant: string; nav_deposit: string; total_supply: string; ts: string };

export const poolGet = proc({
  name: "pool.get",
  kind: "query",
  method: "GET",
  path: "/pool",
  cls: "read",
  description:
    "Free cash, reserved, both NAVs and NAV per share, limits, the queue, the deposit freeze, past changes in NAV per share over stated windows (never annualised), the pool return of the last 7 and 30 days between moments when every traded market was settled, the most the pool can lose on the newest listed day, the opening amount and the timelock delay in force",
  input: z.object({}),
  async run(ctx) {
    const sql = ctx.deps.sql;
    const [p, minDelay] = await Promise.all([
      ctx.deps.chain.pool(),
      ctx.deps.chain.minDelay().catch(() => null),
    ]);
    const nps = (nav: bigint, supply: bigint) => (supply > 0n ? (nav * E6) / supply : null);
    const nowI = nps(p.navInstant, p.totalSupply);
    const nowD = nps(p.navDeposit, p.totalSupply);
    const change = (now: bigint, before: bigint) => ({
      before: before.toString(),
      now: now.toString(),
      changeBps: before > 0n ? Number(((now - before) * 10_000n) / before) : null,
    });
    const at = async (window: string | null) => {
      const [r] = window
        ? await sql<
            Snap[]
          >`select nav_instant::text, nav_deposit::text, total_supply::text, ts from pool_snapshots
            where not missing and total_supply > 0 and nav_instant is not null and nav_deposit is not null
              and ts <= ${tsParam(sql, ctx.deps.now())} - ${window}::interval order by ts desc limit 1`
        : await sql<
            Snap[]
          >`select nav_instant::text, nav_deposit::text, total_supply::text, ts from pool_snapshots
            where not missing and total_supply > 0 and nav_instant is not null and nav_deposit is not null
            order by ts asc limit 1`;
      if (!r || nowI === null || nowD === null) return null;
      const supply = BigInt(r.total_supply);
      return {
        since: enc.ts(r.ts),
        navPerShareInstant: change(nowI, nps(BigInt(r.nav_instant), supply) as bigint),
        navPerShareDeposit: change(nowD, nps(BigInt(r.nav_deposit), supply) as bigint),
      };
    };
    // The pool return compares two moments at which no traded market was open. Both NAVs are equal there and hold
    // every win, loss and fee; at any other moment one NAV takes the open markets' best case and the other the worst.
    const settledAt = async (to: number) => {
      const [r] = await sql<{ nav: string; supply: string; ts: string }[]>`
        select nav_instant::text as nav, total_supply::text as supply, ts from pool_snapshots
        where not missing and traded_live = 0 and total_supply > 0 and nav_instant > 0
          and ts <= ${tsParam(sql, to)} order by ts desc, read_block desc limit 1`;
      return r
        ? { nav: BigInt(r.nav), supply: BigInt(r.supply), ts: enc.ts(r.ts) as number }
        : null;
    };
    const now = ctx.deps.now();
    const last = await settledAt(now);
    const returnOver = async (days: number) => {
      const start = now - days * DAY;
      const from = await settledAt(start);
      // Without such a moment before the window and one inside it there is nothing to measure.
      if (!from || !last || last.ts <= start) return null;
      const base = from.nav * last.supply;
      return {
        from: from.ts,
        to: last.ts,
        bps: Number(((last.nav * from.supply - base) * 10_000n) / base),
      };
    };
    const [day] = await sql<{ day_id: number; n: string; budget: string }[]>`
      select day_id, count(*)::text as n, sum(budget)::text as budget from markets
      where day_id = (select max(day_id) from markets) group by day_id`;
    const opening = ctx.deps.cfg.poolOpeningUsdg;
    // Queued shares are on their way out, so they do not count towards the opening.
    const held = p.navInstant > p.queuedAssetsEstimate ? p.navInstant - p.queuedAssetsEstimate : 0n;
    return ok(ctx, {
      block: Number(p.block),
      freeCash: enc.big(p.freeCash),
      reserved: enc.big(p.reserved),
      navInstant: enc.big(p.navInstant),
      navDeposit: enc.big(p.navDeposit),
      totalSupply: enc.big(p.totalSupply),
      navPerShareInstant: enc.big(nowI),
      navPerShareDeposit: enc.big(nowD),
      limits: p.limits,
      queue: {
        head: enc.big(p.queueHead),
        length: enc.big(p.queueTail - p.queueHead),
        queuedShares: enc.big(p.queuedShares),
        estimate: enc.big(p.queuedAssetsEstimate),
        owedTotal: enc.big(p.owedTotal),
      },
      depositFreezeFrom: p.freezeFrom,
      changes: {
        days7: await at("7 days"),
        days30: await at("30 days"),
        sinceStart: await at(null),
        note: "past changes over the stated windows; not annualised and not a forecast",
      },
      poolReturn: {
        days7: await returnOver(7),
        days30: await returnOver(30),
        note: "measured between two moments when every traded market was settled; not annualised and not a forecast",
      },
      // A market costs the pool its budget at most, so a day costs it at most the budgets of that day's markets.
      dayLoss: day
        ? { date: calendar.isoOf(day.day_id), markets: Number(day.n), budget: day.budget }
        : null,
      opening:
        opening === undefined
          ? null
          : { amount: opening.toString(), heldAmount: held.toString(), listed: !!day },
      timelock: { minDelaySeconds: minDelay },
    });
  },
});
