import { calendar, settlement } from "@closari/core";
import { toAddress } from "@closari/db";
import { mapLimit } from "@closari/service";
import { z } from "zod";
import { enc } from "../envelope.ts";
import { marketKind } from "./encode.ts";
import type { Ctx } from "./registry.ts";
import { ok, proc } from "./registry.ts";
import { zAddress } from "./schemas.ts";

const CLAIM_READS = 8;
const b = (a: string) => Buffer.from(a.slice(2), "hex");
export type PosRow = {
  market: Buffer;
  ticker: string | null;
  day_id: number;
  kind: number;
  state: number;
  winner: number | null;
  void_reason: number | null;
  halt_ts: string;
  outcome: number;
  shares: string;
  fees_paid: string;
  net_paid: string;
  last_prices: string[] | null;
  prior_wad: string[];
};

export async function positionRows(ctx: Ctx, account: string) {
  return ctx.deps.sql<PosRow[]>`
    select p.market, a.ticker, m.day_id, m.kind, m.state, m.winner, m.void_reason, m.halt_ts, p.outcome,
           p.shares::text, p.fees_paid::text, p.net_paid::text, m.prior_wad,
           (select t.prices_wad from trades t where t.market = p.market order by t.block desc, t.log_index desc limit 1) as last_prices
    from positions p join markets m on m.address = p.market left join assets a on a.token = m.token
    where p.owner = ${b(account)} order by m.day_id desc, p.market, p.outcome`;
}

/** Live claimable (read live, never stored for open markets) for every final market the account holds or is owed. */
export async function claimables(ctx: Ctx, account: string) {
  const ms = await ctx.deps.sql<{ market: Buffer }[]>`
    select p.market from positions p join markets m on m.address = p.market
      where p.owner = ${b(account)} and m.state <> 0
        and not exists (select 1 from claims c where c.market = p.market and c.account = p.owner and c.status = 'paid')
    union select c.market from claims c where c.account = ${b(account)} and c.status = 'deferred'`;
  const reads = await mapLimit(ms, CLAIM_READS, async (r) => {
    const market = toAddress(r.market);
    return { market, amount: await ctx.deps.chain.claimable(market, account as `0x${string}`) };
  });
  const out = reads
    .filter((x) => x.amount > 0n)
    .map((x) => ({ market: x.market, amount: x.amount.toString() }));
  return out.sort((x, y) => (x.market < y.market ? -1 : 1));
}

/** A position as positions.get and accounts.get show it. `kind` is ABOVE or RANGE (encode.ts marketKind): kind 2 is
 *  reserved and never listed (Chainlink settlement spec C11), so a row with it is a data error, never shown. */
export const encodePosition = (p: PosRow) => ({
  market: toAddress(p.market),
  ticker: p.ticker,
  date: calendar.isoOf(p.day_id),
  kind: marketKind(p.kind, toAddress(p.market)),
  state: settlement.stateName(p.state),
  winner: p.winner,
  voidReason: p.void_reason === null ? null : settlement.voidReasonName(p.void_reason),
  haltTs: enc.ts(p.halt_ts) as number,
  outcome: p.outcome,
  shares: p.shares,
  feesPaid: p.fees_paid,
  netPaid: p.net_paid,
  netPaidNote: "analytics only; never used for payouts",
});

export const positionsGet = proc({
  name: "positions.get",
  kind: "query",
  method: "GET",
  path: "/positions/:account",
  cls: "read",
  description: "Open positions, amounts claimable now (read live) and deferred claims",
  input: z.object({ account: zAddress }),
  async run(ctx, { account }) {
    const rows = (await positionRows(ctx, account)).filter((p) => BigInt(p.shares) > 0n);
    const deferred = await ctx.deps.sql<{ market: Buffer; amount: string; block: string }[]>`
      select market, amount::text, block::text from claims
      where account = ${b(account)} and status = 'deferred' order by market`;
    return ok(ctx, {
      account,
      positions: rows.map(encodePosition),
      claimable: await claimables(ctx, account),
      deferred: deferred.map((d) => ({
        market: toAddress(d.market),
        amount: d.amount,
        block: Number(d.block),
      })),
    });
  },
});
