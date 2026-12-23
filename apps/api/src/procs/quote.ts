import { z } from "zod";
import { marketMeta, quoteOrLast } from "../trade/quote.ts";
import { ok, proc } from "./registry.ts";
import { zAddress, zUint256 } from "./schemas.ts";

export const marketsQuote = proc({
  name: "markets.quote",
  kind: "query",
  method: "GET",
  path: "/markets/:address/quote",
  cls: "quote",
  description:
    "The contract's own quote at one pinned block, with the prices then and the off-chain price after",
  input: z.object({
    address: zAddress,
    outcome: z.coerce.number().int().min(0).max(7).describe("Outcome index"),
    shares: zUint256,
    side: z.enum(["buy", "sell"]).describe("buy or sell"),
    account: zAddress.optional(),
  }),
  async run(ctx, i) {
    const meta = await marketMeta(ctx.deps.sql, i.address);
    return ok(
      ctx,
      await quoteOrLast(ctx.deps, meta, {
        outcome: i.outcome,
        shares: i.shares,
        side: i.side,
        account: i.account,
      }),
    );
  },
});
