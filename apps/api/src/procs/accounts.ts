import { type Sql, toAddress } from "@closari/db";
import { z } from "zod";
import { tierOf } from "../chain.ts";
import { enc } from "../envelope.ts";
import { RELAY_COUNTED } from "../trade/relay.ts";
import { claimables, encodePosition, positionRows } from "./positions.ts";
import { ok, proc } from "./registry.ts";
import { zAddress } from "./schemas.ts";

const b = (a: string) => Buffer.from(a.slice(2), "hex");
const WAD = 10n ** 18n;

/** What an account put into the pool and took out, by its own events: the USDC of deposits for its shares, the USDC of its
 *  withdrawals (paid, or owed to the receiver it named), the shares that wait in the queue, and the balance that follows. */
async function poolHistory(sql: Sql, account: Buffer) {
  const [d] = await sql<Record<"deposited" | "minted" | "paid" | "burned", string>[]>`
    select coalesce(sum(assets) filter (where kind = 'deposit'), 0)::text as deposited,
      coalesce(sum(shares) filter (where kind = 'deposit'), 0)::text as minted,
      coalesce(sum(assets) filter (where kind = 'withdrawInstant'), 0)::text as paid,
      coalesce(sum(shares) filter (where kind = 'withdrawInstant'), 0)::text as burned
    from pool_events
    where (kind = 'deposit' and receiver = ${account}) or (kind = 'withdrawInstant' and account = ${account})`;
  const [q] = await sql<Record<"shares" | "waiting" | "paid", string>[]>`
    select coalesce(sum(shares), 0)::text as shares, coalesce(sum(processed_assets), 0)::text as paid,
      coalesce(sum(shares) filter (where processed_assets is null), 0)::text as waiting
    from withdraw_requests where owner = ${account}`;
  const n = (v: string | undefined) => BigInt(v ?? "0");
  return {
    deposited: n(d?.deposited),
    withdrawn: n(d?.paid) + n(q?.paid),
    waiting: n(q?.waiting),
    expected: n(d?.minted) - n(d?.burned) - n(q?.shares),
  };
}

export const accountsGet = proc({
  name: "accounts.get",
  kind: "query",
  method: "GET",
  path: "/accounts/:account",
  cls: "read",
  description:
    "Positions, claimable amounts, P&L per market, staking, LP balance at both NAVs, owed LP payouts, queued requests and relays used today",
  input: z.object({ account: zAddress }),
  async run(ctx, { account }) {
    const sql = ctx.deps.sql;
    const pos = await positionRows(ctx, account);
    const pnl = await sql<
      {
        market: Buffer;
        state: number;
        paid: string;
        received: string;
        claimed: string;
        claim_status: string | null;
        result_at_final: string | null;
      }[]
    >`
      select p.market, m.state, p.paid::text, p.received::text, p.claimed::text, p.claim_status, p.result_at_final::text
      from pnl p join markets m on m.address = p.market where p.account = ${b(account)} order by p.market`;
    const [live, pool, tiers] = await Promise.all([
      ctx.deps.chain.account(account),
      ctx.deps.chain.pool(),
      ctx.deps.chain.tiers(),
    ]);
    // receiver and requested_at are null when requests(id) could not be read (reads_unavailable).
    const requests = await sql<
      {
        id: string;
        owner: Buffer;
        receiver: Buffer | null;
        shares: string;
        requested_at: string | null;
        reads_unavailable: boolean;
      }[]
    >`
      select id::text, owner, receiver, shares::text, requested_at, reads_unavailable from withdraw_requests
      where (owner = ${b(account)} or receiver = ${b(account)}) and processed_assets is null
      order by id::numeric`;
    const today = new Date(ctx.deps.now() * 1_000).toISOString().slice(0, 10);
    const [relays] = await sql<{ n: string }[]>`
      select count(*)::text as n from relays
      where account = ${b(account)} and utc_day = ${today} and status in ${sql(RELAY_COUNTED)}`;
    const worth = (shares: bigint, nav: bigint) =>
      pool.totalSupply > 0n ? (shares * nav) / pool.totalSupply : 0n;
    const value = (nav: bigint) => worth(live.lpBalance, nav);
    const lp = await poolHistory(sql, b(account));
    const queuedValue = worth(lp.waiting, pool.navInstant);
    // Pool shares can be sent like any token, and those transfers are not indexed. Then what an account put in and took
    // out says nothing about what it holds.
    const transferred = live.lpBalance !== lp.expected;
    const mark = (marketHex: string) => {
      const ps = pos.filter((p) => toAddress(p.market) === marketHex);
      return ps.reduce(
        (s, p) =>
          s + (BigInt(p.shares) * BigInt((p.last_prices ?? p.prior_wad)[p.outcome] ?? "0")) / WAD,
        0n,
      );
    };
    return ok(ctx, {
      account,
      positions: pos.map(encodePosition),
      claimable: await claimables(ctx, account),
      pnl: pnl.map((r) => {
        const market = toAddress(r.market);
        const final = r.state !== 0;
        const est = BigInt(r.received) + mark(market) - BigInt(r.paid);
        return {
          market,
          paid: r.paid,
          received: r.received,
          claimed: r.claimed,
          claimStatus: r.claim_status,
          result: final ? r.result_at_final : est.toString(),
          basis: final ? "FINAL" : "ESTIMATE",
        };
      }),
      staking: {
        matureOf: enc.big(live.matureOf),
        pendingOf: { amount: enc.big(live.pendingAmount), since: live.pendingSince },
        discountBps: live.discountBps,
        tier: tierOf(live.matureOf, tiers),
      },
      lp: {
        balance: enc.big(live.lpBalance),
        valueAtNavInstant: enc.big(value(pool.navInstant)),
        valueAtNavDeposit: enc.big(value(pool.navDeposit)),
        owedWithdrawal: enc.big(live.owedWithdrawal),
        deposited: lp.deposited.toString(),
        withdrawn: lp.withdrawn.toString(),
        queuedValue: queuedValue.toString(),
        transferred,
        /** At the value for withdrawals, before the exit fee. It can be negative. */
        result: transferred
          ? null
          : (value(pool.navInstant) + queuedValue + lp.withdrawn - lp.deposited).toString(),
      },
      queuedRequests: requests.map((q) => ({
        id: q.id,
        owner: toAddress(q.owner),
        receiver: q.receiver ? toAddress(q.receiver) : null,
        shares: q.shares,
        requestedAt: enc.ts(q.requested_at),
        detailsUnavailable: q.reads_unavailable,
      })),
      relaysToday: Number(relays?.n ?? 0),
    });
  },
});
