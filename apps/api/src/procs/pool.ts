import { calendar, poolCopy, poolMath } from "@closari/core";
import { tsParam } from "@closari/db";
import { z } from "zod";
import { enc } from "../envelope.ts";
import { dayBudget, depositState, disclosureNow } from "../trade/deposits.ts";
import { ok, proc } from "./registry.ts";

const E6 = 1_000_000n;
const DAY = 86_400;
const ENTRY_SAMPLE = 100n * E6;
type Snap = {
  nav_instant: string;
  nav_deposit: string;
  total_supply: string;
  ts: string;
  read_block: string;
};
/** A fraction num/den. */
type Part = { num: bigint; den: bigint };

export const poolGet = proc({
  name: "pool.get",
  kind: "query",
  method: "GET",
  path: "/pool",
  cls: "read",
  description:
    "Free cash, reserved, both NAVs and NAV per share, limits, the queue, past changes in NAV per share over stated windows (never annualised), the pool return of the last 7 and 30 days between moments when every traded market was settled, the price of a share at the launch and now, the most the pool can lose on the newest listed day, whether it takes deposits, up to which cap, from which amount on and from when they freeze, what a depositor has to read before a deposit, and the timelock delay in force",
  input: z.object({}),
  async run(ctx) {
    const sql = ctx.deps.sql;
    const [p, head, minDelay, depositor] = await Promise.all([
      ctx.deps.chain.pool(),
      ctx.deps.chain.head(),
      ctx.deps.chain.minDelay().catch(() => null),
      ctx.deps.chain.depositor().catch(() => null),
    ]);
    const nps = (nav: bigint, supply: bigint) => (supply > 0n ? (nav * E6) / supply : null);
    const nowI = nps(p.navInstant, p.totalSupply);
    const nowD = nps(p.navDeposit, p.totalSupply);
    // USDG that the depositor booked without new shares (bookTransfer) raises the value per share and is no profit.
    // It is taken out as if it had been a deposit at that moment: what the pool is worth later counts for the part
    // that it was worth before the booking. A plain subtraction would show a loss of more than everything when the
    // bookings are bigger than the pool.
    const bookings = await sql<
      { block: string; amount: string; nav_instant: string | null; nav_deposit: string | null }[]
    >`
      select b.block::text, b.amount::text, s.nav_instant::text, s.nav_deposit::text
      from (select block, sum(assets) as amount from pool_events where kind = 'transferBooked' group by block) b
      left join lateral (select nav_instant, nav_deposit from pool_snapshots
        where read_block = b.block and not missing limit 1) s on true
      order by b.block`;
    /** Over the blocks after `from`, up to `to`; null when the pool's value at a booking was not read. */
    const withoutBookings = (from: bigint, to: bigint, nav: "nav_instant" | "nav_deposit") => {
      const part: Part = { num: 1n, den: 1n };
      for (const b of bookings) {
        if (BigInt(b.block) <= from || BigInt(b.block) > to) continue;
        const after = BigInt(b[nav] ?? 0);
        if (after === 0n) return null;
        const before = after - BigInt(b.amount);
        part.num *= before > 0n ? before : 0n;
        part.den *= after;
      }
      return part;
    };
    const change = (now: bigint, before: bigint, part: Part | null) => ({
      before: before.toString(),
      now: now.toString(),
      changeBps:
        part && before > 0n
          ? Number(((now * part.num - before * part.den) * 10_000n) / (before * part.den))
          : null,
    });
    const at = async (window: string | null) => {
      const [r] = window
        ? await sql<
            Snap[]
          >`select nav_instant::text, nav_deposit::text, total_supply::text, ts, read_block::text from pool_snapshots
            where not missing and total_supply > 0 and nav_instant is not null and nav_deposit is not null
              and ts <= ${tsParam(sql, ctx.deps.now())} - ${window}::interval order by ts desc limit 1`
        : await sql<
            Snap[]
          >`select nav_instant::text, nav_deposit::text, total_supply::text, ts, read_block::text from pool_snapshots
            where not missing and total_supply > 0 and nav_instant is not null and nav_deposit is not null
            order by ts asc limit 1`;
      if (!r || nowI === null || nowD === null) return null;
      const supply = BigInt(r.total_supply);
      const part = (nav: "nav_instant" | "nav_deposit") =>
        withoutBookings(BigInt(r.read_block), p.block, nav);
      return {
        since: enc.ts(r.ts),
        navPerShareInstant: change(
          nowI,
          nps(BigInt(r.nav_instant), supply) as bigint,
          part("nav_instant"),
        ),
        navPerShareDeposit: change(
          nowD,
          nps(BigInt(r.nav_deposit), supply) as bigint,
          part("nav_deposit"),
        ),
      };
    };
    // The pool return compares two moments at which no traded market was open. Both NAVs are equal there and hold
    // every win, loss and fee; at any other moment one NAV takes the open markets' best case and the other the worst.
    const settledAt = async (to: number) => {
      const [r] = await sql<{ nav: string; supply: string; ts: string; block: string }[]>`
        select nav_instant::text as nav, total_supply::text as supply, ts, read_block::text as block
        from pool_snapshots
        where not missing and traded_live = 0 and total_supply > 0 and nav_instant > 0
          and ts <= ${tsParam(sql, to)} order by ts desc, read_block desc limit 1`;
      return r
        ? {
            nav: BigInt(r.nav),
            supply: BigInt(r.supply),
            ts: enc.ts(r.ts) as number,
            block: BigInt(r.block),
          }
        : null;
    };
    /** The earliest such moment: the launch, right after the opening deposit. */
    const [opened] = await sql<{ nav: string; supply: string; ts: string; block: string }[]>`
      select nav_instant::text as nav, total_supply::text as supply, ts, read_block::text as block
      from pool_snapshots
      where not missing and traded_live = 0 and total_supply > 0 and nav_instant > 0
      order by ts, read_block limit 1`;
    const launch = opened
      ? {
          nav: BigInt(opened.nav),
          supply: BigInt(opened.supply),
          ts: enc.ts(opened.ts) as number,
          block: BigInt(opened.block),
        }
      : null;
    const now = ctx.deps.now();
    const last = await settledAt(now);
    const returnBetween = (from: typeof launch) => {
      if (!from || !last || last.ts <= from.ts) return null;
      // The contract prices a deposit by navDeposit, so a booking is priced by it too.
      const part = withoutBookings(from.block, last.block, "nav_deposit");
      if (!part) return null;
      const base = from.nav * last.supply * part.den;
      return {
        from: from.ts,
        to: last.ts,
        bps: Number(((last.nav * from.supply * part.num - base) * 10_000n) / base),
      };
    };
    // Without such a moment before the window and one inside it there is nothing to measure.
    const returnOver = async (days: number) => {
      const start = now - days * DAY;
      const from = await settledAt(start);
      return !last || last.ts <= start ? null : returnBetween(from);
    };
    const entry = poolMath.depositQuote(p, ENTRY_SAMPLE);
    const launchPrice = launch && nps(launch.nav, launch.supply);
    const [deposits, budget] = await Promise.all([
      depositState(sql, p, head.timestamp),
      dayBudget(sql),
    ]);
    const [day] = await sql<{ day_id: number; n: string; budget: string }[]>`
      select day_id, count(*)::text as n, sum(budget)::text as budget from markets
      where day_id = (select max(day_id) from markets) group by day_id`;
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
        /** The least worth of a request; null: not read. */
        minRequest: p.minRequest === null ? null : p.minRequest.toString(),
      },
      changes: {
        days7: await at("7 days"),
        days30: await at("30 days"),
        sinceStart: await at(null),
        note: "past changes over the stated windows, without USDG that the depositor booked for no new shares; not annualised and not a forecast",
      },
      poolReturn: {
        days7: await returnOver(7),
        days30: await returnOver(30),
        sinceLaunch: returnBetween(launch),
        note: "measured between two moments when every traded market was settled, without USDG that the depositor booked for no new shares; not annualised and not a forecast",
      },
      // A market costs the pool its budget at most, so a day costs it at most the budgets of that day's markets.
      dayLoss: day
        ? { date: calendar.isoOf(day.day_id), markets: Number(day.n), budget: day.budget }
        : null,
      sharePrice: {
        launch: launchPrice?.toString() ?? null,
        launchAt: launch?.ts ?? null,
        now: enc.big(nowI),
        changeBps:
          launch && launchPrice && nowI !== null
            ? change(nowI, launchPrice, withoutBookings(launch.block, p.block, "nav_instant"))
                .changeBps
            : null,
        note: "USDG per share, at the value for withdrawals and before the exit fee; the change leaves out USDG that the team booked for no new shares; not annualised and not a forecast",
      },
      deposits: {
        status: deposits.status,
        cap: deposits.cap === null ? null : deposits.cap.toString(),
        room: deposits.room === null ? null : deposits.room.toString(),
        min: ctx.deps.cfg.poolMinDeposit.toString(),
        freezeFrom: deposits.freezeFrom,
        reopensAfter: deposits.reopensAfter,
        dayBudget: budget === null ? null : budget.toString(),
        /** What 100 USDG would be worth right after a deposit now: less while open trades stretch the price. */
        entry: {
          assets: ENTRY_SAMPLE.toString(),
          worth: entry.worth.toString(),
          costBps: entry.costBps,
          fair: entry.fair,
        },
      },
      disclosure: disclosureNow(p, budget, minDelay),
      // The team's own address, which the cap does not bind. Null: the read failed.
      funding: { depositor, note: poolCopy.POOL_FUNDING },
      timelock: { minDelaySeconds: minDelay },
    });
  },
});
