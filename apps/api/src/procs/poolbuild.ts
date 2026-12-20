import { z } from "zod";
import { assertOpen } from "../geo.ts";
import { buildPool, type PoolBuildInput } from "../trade/pool.ts";
import { ok, proc } from "./registry.ts";
import { MAX_TS, zAddress, zUint256 } from "./schemas.ts";

export const poolBuild = proc({
  name: "pool.build",
  kind: "mutation",
  method: "POST",
  path: "/pool/build",
  cls: "build",
  description:
    "Calldata for a pool deposit (and its EIP-3009 typed data), an instant withdrawal, a queued withdrawal or a withdrawal claim",
  input: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("deposit"),
      from: zAddress,
      assets: zUint256,
      receiver: zAddress.optional(),
      minShares: zUint256.default(0n),
      deadline: z
        .number()
        .int()
        .min(1)
        .max(MAX_TS)
        .optional()
        .describe("Unix seconds the authorisation is valid before; after the latest block"),
      salt: z
        .string()
        .regex(/^0x[0-9a-fA-F]{64}$/)
        .optional(),
    }),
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
  async run(ctx, i) {
    // D41: a deposit is new exposure; withdrawals stay open.
    if (i.kind === "deposit") assertOpen(ctx, "deposit");
    return ok(ctx, await buildPool(ctx.deps, i as PoolBuildInput));
  },
});
