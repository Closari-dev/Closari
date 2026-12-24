import { poolMath } from "@closari/core";
import { z } from "zod";
import { assertOpen } from "../geo.ts";
import { buildDeposit, buildExit, type DepositInput, type PoolExitInput } from "../trade/pool.ts";
import { ok, proc } from "./registry.ts";
import { zAddress, zUint256 } from "./schemas.ts";

export const poolBuild = proc({
  name: "pool.build",
  kind: "mutation",
  method: "POST",
  path: "/pool/build",
  cls: "build",
  description:
    "Calldata for a pool deposit (with its approval and what the depositor has to read before signing), an instant withdrawal, a queued withdrawal or a withdrawal claim",
  input: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("deposit"),
      from: zAddress,
      assets: zUint256,
      receiver: zAddress.optional(),
      minShares: zUint256.optional(),
      maxEntryCostBps: z
        .number()
        .int()
        .min(0)
        .max(poolMath.MAX_ENTRY_COST_BPS)
        .default(poolMath.ENTRY_COST_BPS)
        .describe("The most the deposit may cost at once, at the value for withdrawals, in bps"),
    }),
    z.object({
      kind: z.literal("withdrawInstant"),
      owner: zAddress,
      shares: zUint256,
      receiver: zAddress.optional(),
      minAssets: zUint256.optional().describe("Default: 0.5% below what the pool pays now"),
    }),
    z.object({
      kind: z.literal("requestWithdraw"),
      owner: zAddress,
      shares: zUint256,
      receiver: zAddress.optional(),
    }),
    z.object({ kind: z.literal("claimWithdrawal"), receiver: zAddress }),
  ]),
  async run(ctx, i) {
    // D41: a deposit is new exposure. The exits are never geofenced.
    if (i.kind === "deposit") {
      assertOpen(ctx, "deposit");
      return ok(ctx, await buildDeposit(ctx.deps, i as DepositInput));
    }
    return ok(ctx, await buildExit(ctx.deps, i as PoolExitInput));
  },
});
