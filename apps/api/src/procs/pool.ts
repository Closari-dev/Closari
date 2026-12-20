import { tsParam } from "@closari/db";
import { z } from "zod";
import { enc } from "../envelope.ts";
import { ok, proc } from "./registry.ts";

const E6 = 1_000_000n;
type Snap = { nav_instant: string; nav_deposit: string; total_supply: string; ts: string };

export const poolGet = proc({
  name: "pool.get",
  kind: "query",
  method: "GET",
  path: "/pool",
  cls: "read",
  description:
    "Free cash, reserved, both NAVs and NAV per share, limits, the queue, the deposit freeze and past changes in NAV per share over stated windows (never annualised)",
  input: z.object({}),
  async run(ctx) {
    const p = await ctx.deps.chain.pool();
    const nps = (nav: bigint, supply: bigint) => (supply > 0n ? (nav * E6) / supply : null);
    const nowI = nps(p.navInstant, p.totalSupply);
    const nowD = nps(p.navDeposit, p.totalSupply);
    const change = (now: bigint, before: bigint) => ({
      before: before.toString(),
      now: now.toString(),
      changeBps: before > 0n ? Number(((now - before) * 10_000n) / before) : null,
    });
    const at = async (window: string | null) => {
      const sql = ctx.deps.sql;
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
      depositFreezeFrom: p.freezeFrom || null,
      changes: {
        days7: await at("7 days"),
        days30: await at("30 days"),
        sinceStart: await at(null),
        note: "past changes over the stated windows; not annualised and not a forecast",
      },
    });
  },
});
