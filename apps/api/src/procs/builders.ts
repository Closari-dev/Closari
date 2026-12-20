import { feeRouterAbi } from "@closari/core";
import { toAddress } from "@closari/db";
import { encodeFunctionData } from "viem";
import { z } from "zod";
import { ok, proc } from "./registry.ts";
import { zAddress } from "./schemas.ts";

export const buildersGet = proc({
  name: "builders.get",
  kind: "query",
  method: "GET",
  path: "/builders/:address",
  cls: "read",
  description:
    "A builder's accruals per market, the markets it can claim now and the claimBuilder calldata",
  input: z.object({ address: zAddress }),
  async run(ctx, { address }) {
    const rows = await ctx.deps.sql<
      { market: Buffer; fees: string; amount: string; claimed: boolean; distributed: boolean }[]
    >`
      select ba.market, ba.fees::text, ba.amount::text, ba.claimed, (fd.market is not null) as distributed
      from builder_accruals ba left join fee_distributions fd on fd.market = ba.market
      where ba.builder = ${Buffer.from(address.slice(2), "hex")} order by ba.market`;
    const accruals = rows.map((r) => ({
      market: toAddress(r.market),
      fees: r.fees,
      amount: r.amount,
      claimed: r.claimed,
      distributed: r.distributed,
    }));
    const claimable = accruals
      .filter((a) => a.distributed && !a.claimed && BigInt(a.amount) > 0n)
      .map((a) => a.market);
    return ok(ctx, {
      builder: address,
      accruals,
      claimable,
      call: claimable.length
        ? {
            to: ctx.deps.contracts.router,
            data: encodeFunctionData({
              abi: feeRouterAbi,
              functionName: "claimBuilder",
              args: [address, claimable],
            }),
            value: "0",
          }
        : null,
    });
  },
});
