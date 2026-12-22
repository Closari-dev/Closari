import { z } from "zod";
import { buildPool, type PoolBuildInput } from "../trade/pool.ts";
import { ok, proc } from "./registry.ts";
import { zAddress, zUint256 } from "./schemas.ts";

export const poolBuild = proc({
  name: "pool.build",
  kind: "mutation",
  method: "POST",
  path: "/pool/build",
  cls: "build",
  description:
    "Calldata for the exits of a pool share holder: an instant withdrawal, a queued withdrawal or a withdrawal claim. The pool takes no deposits from the public",
  input: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("withdrawInstant"),
      owner: zAddress,
      shares: zUint256,
      receiver: zAddress.optional(),
      minAssets: zUint256.default(0n),
    }),
    z.object({
      kind: z.literal("requestWithdraw"),
      owner: zAddress,
      shares: zUint256,
      receiver: zAddress.optional(),
    }),
    z.object({ kind: z.literal("claimWithdrawal"), receiver: zAddress }),
  ]),
  // Never geofenced (D41): exits stay open.
  async run(ctx, i) {
    return ok(ctx, buildPool(ctx.deps.contracts.pool, i as PoolBuildInput));
  },
});
