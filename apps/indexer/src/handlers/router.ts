import { schema } from "@closari/db";
import { eq, inArray } from "drizzle-orm";
import type { Address } from "viem";
import type { PageCtx } from "../context.ts";
import type { Decoded } from "../decode.ts";
import type { Handler } from "./index.ts";
import { argsOf, base, json, key } from "./util.ts";

/** D19: BuilderClaimed names no market, so read builderClaimed(builder, m) for every distributed market the builder
 *  traded on (rows already stored, plus this page's trades and distributions). */
async function builderFlags(ev: Decoded, pc: PageCtx): Promise<Record<string, boolean>> {
  const builder = argsOf(ev).addr("builder");
  const traded = new Set<Address>(pc.pageBuilders.get(builder) ?? []);
  for (const r of await pc.ix.db
    .selectDistinct({ market: schema.trades.market })
    .from(schema.trades)
    .where(eq(schema.trades.builder, builder)))
    traded.add(r.market);
  const ms = [...traded];
  const distributed = new Set<Address>(pc.pageDistributed);
  if (ms.length)
    for (const r of await pc.ix.db
      .select({ m: schema.feeDistributions.market })
      .from(schema.feeDistributions)
      .where(inArray(schema.feeDistributions.market, ms)))
      distributed.add(r.m);
  const out: Record<string, boolean> = {};
  for (const m of ms.filter((x) => distributed.has(x)).sort())
    out[m] = await pc.reader.builderClaimed(builder, m, BigInt(ev.block));
  return out;
}

const routerEvent = (
  kind: string,
  cols: (ev: Decoded) => { account?: Address; amount?: bigint; requested?: bigint },
): Handler => ({
  async apply(ev, pc, tx) {
    await tx
      .insert(schema.routerEvents)
      .values({ ...base(ev, pc), kind, ...cols(ev), args: json(ev.args) })
      .onConflictDoNothing();
  },
});

export const ROUTER_HANDLERS: Record<string, Handler> = {
  "router.Distributed": {
    async prefetch(ev, pc) {
      pc.pageDistributed.add(argsOf(ev).addr("market"));
    },
    async apply(ev, pc, tx) {
      const a = argsOf(ev);
      const market = a.addr("market");
      await tx
        .insert(schema.feeDistributions)
        .values({
          market,
          ...base(ev, pc),
          total: a.big("total"),
          toPool: a.big("toPool"),
          toTreasury: a.big("toTreasury"),
          toBounty: a.big("toBounty"),
          toBuilders: a.big("toBuilders"),
          builderlessToPool: a.big("builderlessToPool"),
        })
        .onConflictDoNothing();
      pc.touched.markets.add(market);
      pc.touched.builderMarkets.add(market);
    },
  },
  "router.BuilderClaimed": {
    async prefetch(ev, pc) {
      // Taken here, in log order: later trades and distributions in the page must not count, and the transaction
      // must not read the chain.
      pc.builderFlags.set(`${ev.tx}:${ev.logIndex}`, await builderFlags(ev, pc));
    },
    async apply(ev, pc, tx) {
      const a = argsOf(ev);
      const builder = a.addr("builder");
      const flags = pc.builderFlags.get(`${ev.tx}:${ev.logIndex}`) ?? {};
      await tx
        .insert(schema.routerEvents)
        .values({
          ...base(ev, pc),
          kind: "BuilderClaimed",
          account: builder,
          amount: a.big("amount"),
          args: { ...json(ev.args), flags },
        })
        .onConflictDoNothing();
      for (const m of Object.keys(flags)) pc.touched.builders.add(key(builder, m));
    },
  },
  "router.BountyFunded": routerEvent("BountyFunded", (ev) => ({
    account: argsOf(ev).addr("from"),
    amount: argsOf(ev).big("amount"),
  })),
  "router.BountyCredited": routerEvent("BountyCredited", (ev) => ({
    account: argsOf(ev).addr("settler"),
    amount: argsOf(ev).big("credited"),
    requested: argsOf(ev).big("requested"),
  })),
  "router.TreasuryClaimed": routerEvent("TreasuryClaimed", (ev) => ({
    account: argsOf(ev).addr("treasury"),
    amount: argsOf(ev).big("amount"),
  })),
  "router.PayoutDeferred": routerEvent("PayoutDeferred", (ev) => ({
    account: argsOf(ev).addr("to"),
    amount: argsOf(ev).big("amount"),
  })),
};
