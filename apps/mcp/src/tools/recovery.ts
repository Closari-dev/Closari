import { z } from "zod";
import { ApiFailure, CLIENT_MESSAGES } from "../api/client.ts";
import type { IntentRecord } from "../api/types.ts";
import { FIELD, INTENT_NEXT, type IntentStatus } from "../copy.ts";
import { usdg } from "../units.ts";
import { defineTool, nowOf, READ, WRITE, zAddress, zHex32 } from "./define.ts";

export type { IntentStatus } from "../copy.ts";

/** Spec §8a: the first rule that matches wins. `executed` means only that the nonce is used. */
export function intentStatusOf(r: IntentRecord, now: number): IntentStatus {
  const s = r.relay?.status;
  if (s === "mined") return "MINED";
  if (s === "sent") return "SENT";
  if (s === "reverted") return "REVERTED";
  if (s === "superseded" || r.executed === true) return "SUPERSEDED";
  if (s === "dropped") return "DROPPED";
  if (r.modeCurrent === false) return "MODE_CHANGED";
  // A purged record (deadline null) is past its deadline: the API purges only after it.
  if (r.deadline === null || r.deadline <= now) return "EXPIRED";
  return "BUILT";
}

const txSuffix = (r: IntentRecord) => (r.relay?.txHash ? ` Transaction ${r.relay.txHash}.` : "");

/** The success result shared by the status tool and the duplicate-relay path. */
export function intentOutput(r: IntentRecord, status: IntentStatus, summary: string, extra = {}) {
  return {
    summary,
    data: r,
    extra: { status, ...extra },
    nextSteps: [INTENT_NEXT[status]],
  };
}

export const getIntentStatus = defineTool({
  name: "closari_get_intent_status",
  input: z.object({ intentId: zHex32(FIELD.intentId) }),
  annotations: READ,
  async run(deps, i) {
    try {
      const r = await deps.api.intent(i.intentId);
      const status = intentStatusOf(r.data, nowOf(deps));
      return {
        ...intentOutput(r.data, status, `Intent ${r.data.intentId}: ${status}.${txSuffix(r.data)}`),
        meta: r.meta,
      };
    } catch (e) {
      if (!(e instanceof ApiFailure && e.code === "NOT_FOUND")) throw e;
      return {
        summary: `Intent ${i.intentId}: UNKNOWN.`,
        data: { intentId: i.intentId },
        extra: { status: "UNKNOWN" },
        nextSteps: [INTENT_NEXT.UNKNOWN],
      };
    }
  },
});

export const buildLpClaim = defineTool({
  name: "closari_build_lp_claim",
  input: z.object({ receiver: zAddress(FIELD.account) }),
  annotations: WRITE,
  async run({ api }, i) {
    const a = await api.account(i.receiver);
    const owed = a.data.lp?.owedWithdrawal;
    if (owed === undefined)
      throw new ApiFailure("API_BAD_RESPONSE", CLIENT_MESSAGES.API_BAD_RESPONSE, 200);
    const queued = a.data.queuedRequests ?? [];
    if (BigInt(owed) === 0n)
      return {
        summary: "No LP payout is owed to this receiver.",
        data: { receiver: i.receiver, owedWithdrawal: "0", queuedRequests: queued },
        meta: a.meta,
        ...(queued.length
          ? {
              nextSteps: [
                "Queued withdrawal requests are processed in order by the pool; check again later.",
              ],
            }
          : {}),
      };
    const c = await api.buildPoolClaim(i.receiver);
    return {
      summary: `${usdg(owed)} LP payout owed; send claimWithdrawal(${i.receiver}).`,
      data: { receiver: i.receiver, owedWithdrawal: owed, call: c.data },
      meta: c.meta,
      display: { owed: usdg(owed) },
      nextSteps: ["Send the call from any account; the payout goes to the receiver."],
    };
  },
});
