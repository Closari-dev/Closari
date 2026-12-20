import { z } from "zod";
import { ApiFailure, type BuildBody } from "../api/client.ts";
import type { BuildResult } from "../api/types.ts";
import { FIELD, NEXT_STEPS, plural, RELAY_UNCERTAIN } from "../copy.ts";
import { ToolInputError } from "../errors.ts";
import { fromBase, isoTime, toBase, usdg } from "../units.ts";
import {
  defineTool,
  nowOf,
  WRITE,
  zAddress,
  zAmount,
  zHex32,
  zOutcome,
  zSide,
  zSignature,
} from "./define.ts";
import { quoteDisplay } from "./markets.ts";
import { intentOutput, intentStatusOf } from "./recovery.ts";

export function nextStepsFor(b: BuildResult): string[] {
  const steps: string[] = [];
  if (b.mode === "eip3009") steps.push(NEXT_STEPS.sign, NEXT_STEPS.relay, NEXT_STEPS.directAlt);
  else if (b.mode === "permit2") {
    if (b.approve) steps.push(NEXT_STEPS.permit2Approve);
    steps.push(NEXT_STEPS.sign, NEXT_STEPS.relay, NEXT_STEPS.directAlt);
  } else steps.push(b.quote.side === "sell" ? NEXT_STEPS.directSell : NEXT_STEPS.directBuy);
  if (!b.fundsChecked) steps.push(NEXT_STEPS.fundsUnchecked);
  return steps;
}

export const buildTrade = defineTool({
  name: "closari_build_trade",
  input: z.object({
    address: zAddress(FIELD.address),
    owner: zAddress(FIELD.owner),
    outcome: zOutcome,
    shares: zAmount(FIELD.shares),
    side: zSide,
    maxTotal: zAmount(FIELD.maxTotal).optional(),
    minNet: zAmount(FIELD.minNet).optional(),
    slippageBps: z.number().int().min(0).max(500).optional().describe(FIELD.slippageBps),
    deadline: z.number().int().min(0).optional().describe(FIELD.deadline),
    builder: zAddress(FIELD.builder).optional(),
    mode: z.enum(["auto", "eip3009", "permit2", "direct"]).default("auto").describe(FIELD.mode),
  }),
  annotations: WRITE,
  async run({ api, cfg }, i) {
    if (i.side === "sell" && i.maxTotal !== undefined)
      throw new ToolInputError("maxTotal", "is for buys; use minNet for a sell");
    if (i.side === "buy" && i.minNet !== undefined)
      throw new ToolInputError("minNet", "is for sells; use maxTotal for a buy");
    const builder = i.builder ?? cfg.builder ?? undefined;
    const body: BuildBody = {
      market: i.address,
      owner: i.owner,
      outcome: i.outcome,
      side: i.side,
      shares: toBase("shares", i.shares, { positive: true }).toString(),
      ...(i.maxTotal !== undefined
        ? { maxTotal: toBase("maxTotal", i.maxTotal, { positive: true }).toString() }
        : {}),
      ...(i.minNet !== undefined
        ? { minNet: toBase("minNet", i.minNet, { positive: true }).toString() }
        : {}),
      ...(i.slippageBps !== undefined ? { slippageBps: i.slippageBps } : {}),
      ...(i.deadline !== undefined ? { deadline: i.deadline } : {}),
      ...(builder ? { builder } : {}),
      mode: i.mode,
    };
    const r = await api.buildTrade(body);
    const b = r.data;
    return {
      summary: `Built a ${b.quote.side} of ${fromBase(b.intent.shares)} shares of outcome ${b.intent.outcome} (${b.mode}). Intent ${b.intentId}.`,
      data: b,
      meta: r.meta,
      display: {
        ...quoteDisplay(b.quote),
        limit: usdg(b.intent.maxTotal),
        limitMeaning:
          b.quote.side === "buy"
            ? "most USDG paid, fee included"
            : "least USDG received, after the fee",
        deadline: isoTime(Number(b.intent.deadline)),
        gasLimit: b.direct.gas,
      },
      nextSteps: nextStepsFor(b),
    };
  },
});

export const relaySignedTrade = defineTool({
  name: "closari_relay_signed_trade",
  input: z.object({ intentId: zHex32(FIELD.intentId), signature: zSignature }),
  annotations: { ...WRITE, destructiveHint: true, idempotentHint: false },
  async run(deps, i) {
    const { api } = deps;
    let r: Awaited<ReturnType<typeof api.relay>>;
    try {
      r = await api.relay({ intentId: i.intentId, signature: i.signature });
    } catch (e) {
      if (e instanceof ApiFailure && (e.code === "API_TIMEOUT" || e.code === "API_UNREACHABLE"))
        throw new ApiFailure(e.code, e.message, e.status, e.details, e.retryAfter, RELAY_UNCERTAIN);
      if (!(e instanceof ApiFailure && e.code === "RELAY_DUPLICATE")) throw e;
      // D27: an intent executes at most once, so a duplicate is reported as its status. Lookup failure: the original error.
      let rec: Awaited<ReturnType<typeof api.intent>>;
      try {
        rec = await api.intent(i.intentId);
      } catch {
        throw e;
      }
      const status = intentStatusOf(rec.data, nowOf(deps));
      const tx = rec.data.relay?.txHash ? ` Transaction ${rec.data.relay.txHash}.` : "";
      const executed = status === "SENT" || status === "MINED" || status === "SUPERSEDED";
      const summary = executed
        ? `Already relayed: intent ${rec.data.intentId} is ${status}.${tx}`
        : `Intent ${rec.data.intentId} is ${status}; it was not executed by this relay.${tx}`;
      return {
        ...intentOutput(rec.data, status, summary, { alreadyRelayed: true }),
        meta: rec.meta,
      };
    }
    return {
      summary: `Relayed as relay ${r.data.relayId}: transaction ${r.data.txHash}.`,
      data: r.data,
      meta: r.meta,
      nextSteps: [NEXT_STEPS.afterRelay],
    };
  },
});

export const buildClaim = defineTool({
  name: "closari_build_claim",
  input: z.object({
    account: zAddress(FIELD.account),
    markets: z.array(zAddress(FIELD.address)).max(100).optional().describe(FIELD.markets),
  }),
  annotations: WRITE,
  async run({ api }, i) {
    const r = await api.buildClaims(i.account);
    const want = i.markets ? new Set(i.markets.map((m) => m.toLowerCase())) : null;
    const calls = r.data.calls.filter((c) => !want || want.has(c.market.toLowerCase()));
    const data = { ...r.data, calls };
    if (!calls.length) return { summary: NEXT_STEPS.nothingToClaim, data, meta: r.meta };
    const total = calls.reduce((s, c) => s + BigInt(c.amount), 0n);
    return {
      summary: `${plural(calls.length, "claim transaction", "claim transactions")} for ${usdg(total)} in total.`,
      data,
      meta: r.meta,
      display: {
        total: usdg(total),
        perMarket: calls.map((c) => ({ market: c.market, amount: usdg(c.amount) })),
      },
      nextSteps: [NEXT_STEPS.claim],
    };
  },
});
