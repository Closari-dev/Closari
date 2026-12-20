import { z } from "zod";
import { ApiError } from "../errors.ts";
import type { KeyService } from "../keys.ts";
import { ok, proc } from "./registry.ts";
import { zAddress } from "./schemas.ts";

const keysOf = (deps: { services: Record<string, unknown> }) => {
  const k = deps.services.keys as KeyService | undefined;
  if (!k) throw new ApiError("INTERNAL");
  return k;
};

export const keysCreate = proc({
  name: "keys.create",
  kind: "mutation",
  method: "POST",
  path: "/keys",
  cls: "key",
  description:
    "A new anonymous API key, shown once; only its SHA-256 is kept. No email or identity. At most 5 per IP per UTC day",
  input: z.object({}),
  async run(ctx) {
    const { key, prefix } = await keysOf(ctx.deps).create(ctx.client.ip);
    return ok(ctx, { key, prefix, note: "Shown once. Send it as Authorization: Bearer <key>." });
  },
});

export const keysLink = proc({
  name: "keys.link",
  kind: "mutation",
  method: "POST",
  path: "/keys/link",
  cls: "key",
  description:
    "Links the key in the Authorization header to a staking account by an EIP-712 signature, for 30 days",
  input: z.object({
    account: zAddress,
    issuedAt: z
      .number()
      .int()
      .min(0)
      .max(2 ** 40)
      .describe("Unix seconds, within 10 minutes of the server clock"),
    signature: z
      .string()
      .regex(/^0x(?:[0-9a-fA-F]{2}){1,4096}$/)
      .describe("EIP-712 signature over ClosariApiKey(keyHash, account, issuedAt)"),
  }),
  async run(ctx, i) {
    return ok(
      ctx,
      await keysOf(ctx.deps).link(ctx.client.apiKey, {
        ...i,
        signature: i.signature.toLowerCase() as `0x${string}`,
      }),
    );
  },
});
