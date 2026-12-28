import { settlement } from "@closari/core";
import { schema } from "@closari/db";
import { eq } from "drizzle-orm";
import type { Address } from "viem";
import type { PageCtx } from "../context.ts";
import type { Decoded } from "../decode.ts";
import type { Handler } from "./index.ts";
import { argsOf, base, json, key, strs, ZERO } from "./util.ts";

/** So many holders are asked about at once. */
const AT_ONCE = 20;
/** Two days of every stock. */
const KEPT_EVENTS = 24;
/** What was read before a page failed, by event: the page is taken again, and a day with many holders must get further each time.
 *  The block's hash is part of the key, so nothing of a block that was replaced is used. */
const partly = new WeakMap<PageCtx["ix"], Map<string, Map<Address, bigint>>>();

/** Every holder's claimable at the final block, stored on the Resolved/Voided row (spec adjustment 4). */
async function holdersClaimable(ev: Decoded, pc: PageCtx): Promise<Record<string, string>> {
  const fromDb = await pc.ix.db
    .selectDistinct({ owner: schema.trades.owner })
    .from(schema.trades)
    .where(eq(schema.trades.market, ev.address));
  const owners = new Set<Address>([
    ...fromDb.map((r) => r.owner),
    ...(pc.pageOwners.get(ev.address) ?? []),
  ]);
  const kept = partly.get(pc.ix) ?? new Map<string, Map<Address, bigint>>();
  partly.set(pc.ix, kept);
  const id = `${ev.blockHash}:${ev.tx}:${ev.logIndex}`;
  const read = kept.get(id) ?? new Map<Address, bigint>();
  kept.set(id, read);
  for (const old of [...kept.keys()].slice(0, -KEPT_EVENTS)) kept.delete(old);
  const sorted = [...owners].sort();
  const missing = sorted.filter((o) => !read.has(o));
  for (let i = 0; i < missing.length; i += AT_ONCE) {
    const got = await Promise.allSettled(
      missing.slice(i, i + AT_ONCE).map(async (o) => {
        read.set(o, await pc.reader.claimable(ev.address, o, BigInt(ev.block)));
      }),
    );
    const failed = got.find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
  }
  return Object.fromEntries(sorted.map((o) => [o.toLowerCase(), String(read.get(o))]));
}

const finalEvent = (kind: "Resolved" | "Voided"): Handler => ({
  async prefetch(ev, pc) {
    // Taken here, in log order: the holders are the trades stored before this page plus this page's earlier ones.
    pc.claimables.set(`${ev.tx}:${ev.logIndex}`, await holdersClaimable(ev, pc));
  },
  async apply(ev, pc, tx) {
    const a = argsOf(ev);
    const claimables = pc.claimables.get(`${ev.tx}:${ev.logIndex}`) ?? {};
    await tx
      .insert(schema.marketEvents)
      .values({ ...base(ev, pc), market: ev.address, kind, args: { ...json(ev.args), claimables } })
      .onConflictDoNothing();
    pc.touched.markets.add(ev.address);
    pc.touched.pnlMarkets.add(ev.address);
    pc.notes.push({
      type: "market",
      market: ev.address,
      block: ev.block,
      state: kind === "Resolved" ? "RESOLVED" : "VOIDED",
      winner: kind === "Resolved" ? a.num("winner") : null,
      voidReason: kind === "Voided" ? settlement.voidReasonName(a.num("reason")) : null,
      voidPricesWad: kind === "Voided" ? strs(a.bigs("voidPricesWad")) : [],
    });
  },
});

const claimEvent = (kind: "Claimed" | "ClaimDeferred"): Handler => ({
  async apply(ev, pc, tx) {
    const a = argsOf(ev);
    const account = a.addr("account");
    await tx
      .insert(schema.claimEvents)
      .values({ ...base(ev, pc), market: ev.address, account, kind, amount: a.big("amount") })
      .onConflictDoNothing();
    pc.touched.claims.add(key(ev.address, account));
    pc.touched.pnl.add(key(ev.address, account));
  },
});

export const MARKET_HANDLERS: Record<string, Handler> = {
  "market.Trade": {
    async prefetch(ev, pc) {
      const a = argsOf(ev);
      pc.pageOwners.set(
        ev.address,
        (pc.pageOwners.get(ev.address) ?? new Set()).add(a.addr("owner")),
      );
      const builder = a.addr("builder");
      if (builder !== ZERO)
        pc.pageBuilders.set(builder, (pc.pageBuilders.get(builder) ?? new Set()).add(ev.address));
    },
    async apply(ev, pc, tx) {
      const a = argsOf(ev);
      const owner = a.addr("owner");
      const builder = a.addr("builder");
      const prices = a.bigs("pricesWad");
      const row = base(ev, pc);
      await tx
        .insert(schema.trades)
        .values({
          ...row,
          market: ev.address,
          owner,
          outcome: a.num("outcome"),
          isBuy: a.bool("isBuy"),
          shares: a.big("shares"),
          gross: a.big("gross"),
          fee: a.big("fee"),
          builder: builder === ZERO ? null : builder,
          pricesWad: strs(prices),
        })
        .onConflictDoNothing();
      await tx
        .insert(schema.pricePoints)
        .values(
          prices.map((p, i) => ({
            ts: row.ts,
            market: ev.address,
            outcome: i,
            priceWad: p,
            tradeTx: ev.tx,
            logIndex: ev.logIndex,
            block: ev.block,
          })),
        )
        .onConflictDoNothing();
      pc.touched.positions.add(key(ev.address, owner));
      pc.touched.pnl.add(key(ev.address, owner));
      pc.touched.markets.add(ev.address);
      if (builder !== ZERO) pc.touched.builders.add(key(builder, ev.address));
      pc.ix.recentTrades.add(ev.address);
      const ts = Math.floor(row.ts.getTime() / 1_000);
      pc.notes.push(
        {
          type: "trade",
          market: ev.address,
          block: ev.block,
          ts,
          tx: ev.tx,
          logIndex: ev.logIndex,
          owner,
          outcome: a.num("outcome"),
          isBuy: a.bool("isBuy"),
          shares: a.big("shares").toString(),
          gross: a.big("gross").toString(),
          fee: a.big("fee").toString(),
          builder: builder === ZERO ? null : builder,
          pricesWad: strs(prices),
        },
        { type: "prices", market: ev.address, block: ev.block, ts, pricesWad: strs(prices) },
      );
      const meta = pc.ix.known.markets.get(ev.address);
      if (meta && ts >= meta.haltTs)
        pc.findings.push({
          code: "lateTrade",
          key: `lateTrade:${ev.address}:${ev.tx}:${ev.logIndex}`,
          msg: "a trade at or after the market's halt time (I7)",
          detail: { market: ev.address, tx: ev.tx, ts, haltTs: meta.haltTs },
        });
    },
  },
  "market.Resolved": finalEvent("Resolved"),
  "market.Voided": finalEvent("Voided"),
  "market.Claimed": claimEvent("Claimed"),
  "market.ClaimDeferred": claimEvent("ClaimDeferred"),
  "market.Swept": {
    async apply(ev, pc, tx) {
      await tx
        .insert(schema.marketEvents)
        .values({ ...base(ev, pc), market: ev.address, kind: "Swept", args: json(ev.args) })
        .onConflictDoNothing();
      pc.touched.markets.add(ev.address);
    },
  },
};
