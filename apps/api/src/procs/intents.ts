import { toAddress, toHex } from "@closari/db";
import { safeErrorText } from "@closari/service";
import { z } from "zod";
import { enc } from "../envelope.ts";
import { ApiError } from "../errors.ts";
import { readsOf } from "../reads.ts";
import type { IntentJson } from "../trade/intent.ts";
import { tradingTime } from "../trade/quote.ts";
import { nonceUsed } from "../trade/supersede.ts";
import type { UsdgService } from "../trade/usdg.ts";
import { ok, proc } from "./registry.ts";

const b = (h: string) => Buffer.from(h.slice(2), "hex");
type Mode = "eip3009" | "permit2" | "direct";
type RelayStatus = "sent" | "mined" | "reverted" | "dropped" | "superseded";

export const intentsGet = proc({
  name: "trades.intent",
  kind: "query",
  method: "GET",
  path: "/intents/:intentId",
  cls: "read",
  description:
    "A built or relayed intent: whether it is still stored, whether its signing mode is still current, whether its nonce is used (by a trade or a cancellation) at one pinned block (null: not known yet, so do not order again), and its relay",
  input: z.object({
    intentId: z
      .string()
      .regex(/^0x[0-9a-fA-F]{64}$/)
      .transform((h) => h.toLowerCase() as `0x${string}`)
      .describe("The intent id from trades.build"),
  }),
  async run(ctx, { intentId }) {
    const deps = ctx.deps;
    const sql = deps.sql;
    const [ti] = await sql<{ owner: Buffer; market: Buffer; mode: string; intent: IntentJson }[]>`
      select owner, market, mode, intent from trade_intents where intent_id = ${b(intentId)}`;
    const [rl] = await sql<
      {
        id: number;
        account: Buffer;
        market: Buffer;
        mode: string;
        tx: Buffer | null;
        status: string;
        error_code: string | null;
        created_at: string;
      }[]
    >`select id, account, market, mode, tx, status, error_code, created_at from relays
      where intent_id = ${b(intentId)}`;
    if (!ti && !rl) throw new ApiError("NOT_FOUND", { intentId });
    const owner = toAddress((ti?.owner ?? rl?.account) as Buffer);
    const market = toAddress((ti?.market ?? rl?.market) as Buffer);
    // The relay row records the mode the intent was actually sent with; trade_intents may hold an older build.
    const mode = (rl?.mode ?? ti?.mode) as Mode;
    const usdg = deps.services.usdg as UsdgService | undefined;
    const modeCurrent =
      mode === "direct" || !usdg ? null : mode === (usdg.eip3009Ready() ? "eip3009" : "permit2");
    // Our transaction used the nonce, or the one that came before it.
    let executed: boolean | null =
      rl?.status === "mined" || rl?.status === "superseded" ? true : null;
    if (executed === null && mode !== "direct" && deps.client) {
      try {
        const { number, timestamp } = await deps.chain.head();
        const shared = readsOf(deps.client);
        executed = await nonceUsed((call) => shared.read(call, number), deps.contracts.usdg, {
          mode,
          owner,
          intentId,
        });
        // The block can be some seconds old, and "not used" is taken as leave to order again. So it is said only of a block after
        // the deadline (an intent that is purged is long past it), or while no relay has sent the order and its time still runs.
        const deadline = ti ? Number(ti.intent.deadline) : 0;
        const open = !rl && tradingTime(deps, { timestamp }) <= deadline;
        if (!executed && timestamp <= deadline && !open) executed = null;
      } catch (e) {
        // Unknown: an RPC failure, or USDC's EIP-3009 facet removed (authorizationState reverts).
        deps.log("warn", "intent nonce read failed", { error: safeErrorText(e) });
      }
    }
    return ok(ctx, {
      intentId,
      owner,
      market,
      mode,
      // Unix seconds; null once the intent is purged (an hour after its deadline) and only the relay row is left.
      deadline: ti ? Number(ti.intent.deadline) : null,
      stored: !!ti,
      modeCurrent,
      executed,
      relay: rl
        ? {
            relayId: Number(rl.id),
            txHash: rl.tx ? toHex(rl.tx) : null,
            status: rl.status as RelayStatus,
            errorCode: rl.error_code,
            createdAt: enc.ts(rl.created_at),
          }
        : null,
    });
  },
});
