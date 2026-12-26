import { schema } from "@closari/db";
import type { Address } from "viem";
import type { PageCtx } from "../context.ts";
import type { Decoded } from "../decode.ts";
import type { Handler } from "./index.ts";
import { argsOf, base, json } from "./util.ts";

const configEvent = (kind: string, after?: (ev: Decoded, pc: PageCtx) => void): Handler => ({
  async apply(ev, pc, tx) {
    await tx
      .insert(schema.configEvents)
      .values({ ...base(ev, pc), contract: ev.address, kind, args: json(ev.args) })
      .onConflictDoNothing();
    after?.(ev, pc);
  },
});

/** D22: the ticker is resolved once (config, symbol(), local feed name, address) and stored on the AssetSet row. */
const ticker = (ev: Decoded, pc: PageCtx) => {
  const a = argsOf(ev);
  return pc.ix.tickers.resolve(a.addr("token"), (a.raw("asset") as { clFeed: Address }).clFeed);
};

export const CONFIG_HANDLERS: Record<string, Handler> = {
  "calendar.SessionSet": configEvent("SessionSet", (ev, pc) =>
    pc.touched.days.add(argsOf(ev).num("dayId")),
  ),
  "allowList.AssetSet": {
    async prefetch(ev, pc) {
      await ticker(ev, pc);
    },
    async apply(ev, pc, tx) {
      const t = await ticker(ev, pc);
      await tx
        .insert(schema.configEvents)
        .values({
          ...base(ev, pc),
          contract: ev.address,
          kind: "AssetSet",
          args: {
            ...json(ev.args),
            ticker: t.ticker,
            tickerSource: t.source,
            stockToken: t.stockToken,
          },
        })
        .onConflictDoNothing();
      pc.touched.assets.add(argsOf(ev).addr("token"));
    },
  },
  "factory.SkipSet": configEvent("SkipSet", (ev, pc) =>
    pc.touched.days.add(argsOf(ev).num("dayId")),
  ),
  "factory.ListingPaused": configEvent("ListingPaused"),
  "factory.TemplateSet": configEvent("TemplateSet"),
  "factory.ListingBountySet": configEvent("ListingBountySet"),
  "factory.FeesSet": configEvent("FeesSet"),
  "factory.GuardianVoided": configEvent("GuardianVoided", (ev, pc) =>
    pc.touched.markets.add(argsOf(ev).addr("market")),
  ),
  "oracle.BountiesSet": configEvent("BountiesSet"),
  "pool.LimitsSet": configEvent("LimitsSet"),
  "pool.DepositCapSet": configEvent("DepositCapSet"),
  "router.TreasurySet": configEvent("TreasurySet"),
};
