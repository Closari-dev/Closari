import { z } from "zod";
import { rateIdOf } from "../client.ts";
import { ApiError } from "../errors.ts";
import { assertOpen } from "../geo.ts";
import { buildTrade } from "../trade/build.ts";
import type { RelayService } from "../trade/relay.ts";
import { ok, proc } from "./registry.ts";
import { MAX_TS, zAddress, zUint256 } from "./schemas.ts";

const zHex = (bytes?: number) =>
  z
    .string()
    .regex(bytes ? new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`) : /^0x(?:[0-9a-fA-F]{2}){1,256}$/)
    .transform((h) => h.toLowerCase() as `0x${string}`);
/** 2^40 unix seconds (year 36812): every deadline the API stores or returns is exact as a number. */
export const MAX_INTENT_DEADLINE = 2n ** 40n;
const zDigits = (max: bigint) =>
  z
    .string()
    .regex(/^\d{1,78}$/)
    .refine((v) => BigInt(v) <= max, "out of range");

export const tradesBuild = proc({
  name: "trades.build",
  kind: "mutation",
  method: "POST",
  path: "/trades/build",
  cls: "build",
  description:
    "Typed data to sign (EIP-3009, or Permit2 when EIP-3009 is off) and direct calldata for a trade, with its intent id",
  input: z.object({
    market: zAddress,
    owner: zAddress,
    outcome: z.number().int().min(0).max(7).describe("Outcome index"),
    side: z.enum(["buy", "sell"]).describe("buy or sell"),
    shares: zUint256,
    maxTotal: zUint256.optional(),
    minNet: zUint256.optional(),
    slippageBps: z
      .number()
      .int()
      .min(0)
      .max(500)
      .default(50)
      .describe("Allowed price move in bps when no limit is given, at most 500"),
    deadline: z
      .number()
      .int()
      .min(0)
      .max(MAX_TS)
      .optional()
      .describe("Unix seconds; never after the halt"),
    builder: zAddress.optional(),
    salt: zHex(32).optional(),
    mode: z.enum(["auto", "eip3009", "permit2", "direct"]).default("auto").describe("Signing mode"),
  }),
  async run(ctx, i) {
    // D41: a buy is new exposure; a sell is an exit and stays open.
    if (i.side === "buy") assertOpen(ctx, "buy");
    return ok(ctx, await buildTrade(ctx.deps, i));
  },
});

export const tradesRelay = proc({
  name: "trades.relay",
  kind: "mutation",
  method: "POST",
  path: "/trades/relay",
  cls: "relay",
  description: "Sends a signed buy for its owner; the relayer pays gas and cannot change any field",
  input: z.union([
    z.object({ intentId: zHex(32), signature: zHex() }),
    z.object({
      intent: z.object({
        market: zAddress,
        owner: zAddress,
        outcome: z.number().int().min(0).max(7),
        shares: zDigits(2n ** 256n - 1n),
        maxTotal: zDigits(2n ** 256n - 1n),
        // Bounded so a stored deadline is an exact JS number (and far beyond any halt).
        deadline: zDigits(MAX_INTENT_DEADLINE),
        builder: zAddress,
        salt: zHex(32),
      }),
      mode: z.enum(["eip3009", "permit2"]).describe("The signing mode the intent was built with"),
      signature: zHex(),
    }),
  ]),
  async run(ctx, i) {
    const relay = ctx.deps.services.relay as RelayService | undefined;
    if (!relay || !(await relay.enabled())) throw new ApiError("RELAY_DISABLED");
    // D39: only buys are relayed, so every relay is new exposure.
    assertOpen(ctx, "relay");
    return ok(ctx, await relay.relay(i, rateIdOf(ctx.client.ip)));
  },
});
