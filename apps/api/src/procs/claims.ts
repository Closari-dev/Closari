import { iLMSRMarketAbi } from "@closari/core";
import { encodeFunctionData } from "viem";
import { z } from "zod";
import { claimables } from "./positions.ts";
import { ok, proc } from "./registry.ts";
import { zAddress } from "./schemas.ts";

export const claimsBuild = proc({
  name: "claims.build",
  kind: "mutation",
  method: "POST",
  path: "/claims/build",
  cls: "build",
  description:
    "claim(account) calldata for every market with something claimable now; anyone may send it",
  input: z.object({ account: zAddress }),
  async run(ctx, { account }) {
    const items = await claimables(ctx, account);
    return ok(ctx, {
      account,
      calls: items.map((c) => ({
        market: c.market,
        amount: c.amount,
        to: c.market,
        data: encodeFunctionData({
          abi: iLMSRMarketAbi,
          functionName: "claim",
          args: [account],
        }),
        value: "0",
      })),
    });
  },
});
