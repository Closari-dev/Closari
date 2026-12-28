import { gas as gasRules, iLMSRMarketAbi, poolCopy } from "@closari/core";
import { type Address, zeroAddress } from "viem";
import { z } from "zod";
import { ApiFailure, type BuildBody } from "../api/client.ts";
import type { BuildResult, ClaimsBuild } from "../api/types.ts";
import { claimables, claimCall, sellCall } from "../chain/calls.ts";
import type { ChainReader } from "../chain/reader.ts";
import {
  checkedClaims,
  checkedOf,
  checkedTrade,
  DEADLINE_SECONDS,
  DEFAULT_SLIPPAGE_BPS,
  knownOf,
  metaOf,
  refuse,
} from "../check.ts";
import {
  FIELD,
  MCP_MESSAGES,
  NEXT_STEPS,
  outcomeLabel,
  plural,
  RECOVERY_TEXT,
  RELAY_IN_PROGRESS,
  RELAY_UNCERTAIN,
} from "../copy.ts";
import { ToolInputError } from "../errors.ts";
import { withModeOutput } from "../mode.ts";
import { chance, fromBase, isoTime, toBase, usdg } from "../units.ts";
import {
  defineTool,
  nowOf,
  type ToolDeps,
  type ToolOutput,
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

/** D34: a sell's gas limit is core's gas.gasLimit (the estimate plus 25% and 80,000) of the estimate, or of this when the
 *  estimate fails without a decoded revert. */
export const GAS_FALLBACK = 500_000n;
const BPS = 10_000n;

type TradeInput = {
  address: Address;
  owner: Address;
  outcome: number;
  shares: string;
  side: "buy" | "sell";
  maxTotal?: string;
  minNet?: string;
  slippageBps?: number;
  deadline?: number;
  builder?: Address;
  mode: "auto" | "eip3009" | "permit2" | "direct";
};

const tradeFailure = (code: string, message: string) => new ApiFailure(code, message, 0);

/** D34: a sell built from the chain at the head: the market's state and halt checked, the contract's quoteSell, minNet
 *  from slippage, the deadline capped one second before the halt, and the gas estimated from the owner. */
async function sellFromChain(deps: ToolDeps, i: TradeInput): Promise<ToolOutput> {
  if (i.side === "buy") throw tradeFailure("RECOVERY_EXITS_ONLY", MCP_MESSAGES.RECOVERY_EXITS_ONLY);
  if (i.mode === "eip3009" || i.mode === "permit2")
    throw new ToolInputError("mode", "sells are direct only; use auto or direct");
  const chain = deps.chain as ChainReader;
  if (!(await chain.isMarket(i.address))) throw tradeFailure("NOT_FOUND", RECOVERY_TEXT.notMarket);
  const shares = toBase("shares", i.shares, { positive: true });
  const head = await chain.head();
  const m = await chain.market(i.address, head);
  if (m.stateName !== "TRADING")
    throw tradeFailure("MARKET_NOT_TRADING", RECOVERY_TEXT.marketNotTrading);
  const haltTs = Number(m.config.haltTs);
  // The last second before the halt leaves no deadline.
  if (head.timestamp >= haltTs - 1) throw tradeFailure("MARKET_HALTED", RECOVERY_TEXT.marketHalted);
  if (i.outcome >= Number(m.config.n))
    throw new ToolInputError(
      "outcome",
      `this market has ${m.config.n} outcomes (0 to ${Number(m.config.n) - 1})`,
    );
  const held = await chain.read<bigint>(
    { address: i.address, abi: iLMSRMarketAbi, functionName: "shares", args: [i.owner, i.outcome] },
    head,
  );
  if (held < shares)
    throw new ToolInputError("shares", `the owner holds ${fromBase(held)} shares of this outcome`);
  const { gross, fee } = await chain.quoteSell(i.address, i.outcome, shares, i.owner, head.number);
  const net = gross - fee;
  const slippage = BigInt(i.slippageBps ?? DEFAULT_SLIPPAGE_BPS);
  const minNet =
    i.minNet !== undefined
      ? toBase("minNet", i.minNet, { positive: true })
      : (net * (BPS - slippage)) / BPS;
  // A quote, or a default floor, of zero would build a sell with no protection: refused.
  if (net <= 0n || minNet === 0n) throw new ToolInputError("shares", RECOVERY_TEXT.tooSmall);
  const deadline = Math.min(i.deadline ?? head.timestamp + DEADLINE_SECONDS, haltTs - 1);
  if (deadline <= head.timestamp)
    throw new ToolInputError("deadline", "must be after the chain head's time");
  const builder = i.builder ?? deps.cfg.builder ?? zeroAddress;
  const direct = sellCall(i.address, {
    outcome: i.outcome,
    shares,
    minNet,
    deadline: BigInt(deadline),
    builder,
  });
  let gasSource: "estimate" | "fallback" = "estimate";
  let gas: bigint;
  try {
    gas = await chain.estimateGas({ from: i.owner, to: direct.to, data: direct.data });
  } catch (e) {
    if (e instanceof ApiFailure && e.code === "SIMULATION_REVERTED") throw e;
    gasSource = "fallback";
    gas = GAS_FALLBACK;
  }
  gas = gasRules.gasLimit(gas);
  const label = outcomeLabel(m.kindName, i.outcome);
  const quote = {
    block: Number(head.number),
    blockTs: head.timestamp,
    side: "sell" as const,
    outcome: i.outcome,
    shares: shares.toString(),
    gross: gross.toString(),
    fee: fee.toString(),
    total: net.toString(),
    avgPriceWad: ((gross * 10n ** 18n) / shares).toString(),
    haltTs,
    source: "chain" as const,
  };
  const data = {
    intentId: null,
    mode: "direct" as const,
    intent: {
      market: i.address,
      owner: i.owner,
      outcome: i.outcome,
      shares: shares.toString(),
      maxTotal: minNet.toString(),
      minNet: minNet.toString(),
      deadline: deadline.toString(),
      builder,
    },
    quote,
    typedData: null,
    witnessTypeString: null,
    direct: { ...direct, gas: gas.toString() },
    approve: null,
    fundsChecked: true,
    gasSource,
  };
  return {
    summary: `Built a sell of ${fromBase(shares)} shares of outcome ${i.outcome} (${label}, direct) from the chain at block ${head.number}. ${poolCopy.CONTRACT_REVIEW}`,
    data,
    display: {
      outcomeLabel: label,
      shares: fromBase(shares),
      gross: usdg(gross),
      fee: usdg(fee),
      total: usdg(net),
      averagePrice: chance(quote.avgPriceWad),
      haltTime: isoTime(haltTs),
      limit: usdg(minNet),
      limitMeaning: "least USDC received, after the fee",
      deadline: isoTime(deadline),
      gasLimit: gas.toString(),
    },
    nextSteps: [
      NEXT_STEPS.directSell,
      ...(gasSource === "fallback" ? [RECOVERY_TEXT.gasFallback] : []),
    ],
  };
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
  async run(deps, i) {
    if (i.side === "sell" && i.maxTotal !== undefined)
      throw new ToolInputError("maxTotal", "is for buys; use minNet for a sell");
    if (i.side === "buy" && i.minNet !== undefined)
      throw new ToolInputError("minNet", "is for sells; use maxTotal for a buy");
    // A buy ignores the breaker (D32): it always asks the API and is refused with RECOVERY_EXITS_ONLY only when this
    // call finds the API down. Sells and the other exits keep the breaker.
    return withModeOutput(deps, {
      api: () => tradeFromApi(deps, i),
      chain: () => sellFromChain(deps, i),
      ignoreBreaker: i.side === "buy",
    });
  },
});

async function tradeFromApi(deps: ToolDeps, i: TradeInput): Promise<ToolOutput> {
  const { api, cfg } = deps;
  const builder = i.builder ?? cfg.builder ?? undefined;
  const shares = toBase("shares", i.shares, { positive: true });
  const maxTotal =
    i.maxTotal === undefined ? undefined : toBase("maxTotal", i.maxTotal, { positive: true });
  const minNet =
    i.minNet === undefined ? undefined : toBase("minNet", i.minNet, { positive: true });
  const body: BuildBody = {
    market: i.address,
    owner: i.owner,
    outcome: i.outcome,
    side: i.side,
    shares: shares.toString(),
    ...(maxTotal !== undefined ? { maxTotal: maxTotal.toString() } : {}),
    ...(minNet !== undefined ? { minNet: minNet.toString() } : {}),
    ...(i.slippageBps !== undefined ? { slippageBps: i.slippageBps } : {}),
    ...(i.deadline !== undefined ? { deadline: i.deadline } : {}),
    ...(builder ? { builder } : {}),
    mode: i.mode,
  };
  const known = await knownOf(deps, { exit: i.side === "sell" });
  const r = await api.buildTrade(body);
  const { outcome, side, slippageBps, deadline, mode } = i;
  const { data: b, market } = await checkedTrade(
    known,
    {
      ...{ market: i.address, owner: i.owner, outcome, side, shares, limit: maxTotal ?? minNet },
      ...{ slippageBps, deadline, builder, mode },
    },
    r,
    nowOf(deps),
  );
  return {
    summary: `Built a ${b.quote.side} of ${fromBase(b.intent.shares)} shares of outcome ${b.intent.outcome} (${b.mode}). Intent ${b.intentId}. ${poolCopy.CONTRACT_REVIEW}`,
    data: b,
    meta: metaOf(r.meta),
    extra: { checked: checkedOf(known, market) },
    display: {
      ...quoteDisplay(b.quote),
      limit: usdg(b.intent.maxTotal),
      limitMeaning:
        b.quote.side === "buy"
          ? "most USDC paid, fee included"
          : "least USDC received, after the fee",
      deadline: isoTime(Number(b.intent.deadline)),
      gasLimit: b.direct.gas,
    },
    nextSteps: nextStepsFor(b),
  };
}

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
      if (rec.data.intentId.toLowerCase() !== i.intentId) refuse("intentId");
      const status = intentStatusOf(rec.data, nowOf(deps));
      const tx = rec.data.relay?.txHash ? ` Transaction ${rec.data.relay.txHash}.` : "";
      const executed =
        status === "NOT_KNOWN_YET"
          ? null
          : status === "SENT" || status === "MINED" || status === "SUPERSEDED";
      const summary = executed
        ? `Already relayed: intent ${rec.data.intentId} is ${status}.${tx}`
        : executed === null
          ? `It is not known yet whether intent ${rec.data.intentId} was executed.${tx}`
          : `Intent ${rec.data.intentId} is ${status}; it was not executed by this relay.${tx}`;
      const out = intentOutput(rec.data, status, summary, { duplicate: true, executed });
      // D26: a relay row is written only after broadcast, so a relay still in flight reads as BUILT here; a direct
      // trade now could execute alongside it.
      return {
        ...out,
        ...(status === "BUILT" ? { nextSteps: [RELAY_IN_PROGRESS] } : {}),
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

/** The claim result shared by the API and the chain path: the `markets` filter is already applied. */
function claimOutput(data: ClaimsBuild & Record<string, unknown>): Omit<ToolOutput, "meta"> {
  const calls = data.calls;
  if (!calls.length) return { summary: NEXT_STEPS.nothingToClaim, data };
  const total = calls.reduce((s, c) => s + BigInt(c.amount), 0n);
  return {
    summary: `${plural(calls.length, "claim transaction", "claim transactions")} for ${usdg(total)} in total.`,
    data,
    display: {
      total: usdg(total),
      perMarket: calls.map((c) => ({ market: c.market, amount: usdg(c.amount) })),
    },
    nextSteps: [NEXT_STEPS.claim],
  };
}

export const buildClaim = defineTool({
  name: "closari_build_claim",
  input: z.object({
    account: zAddress(FIELD.account),
    markets: z.array(zAddress(FIELD.address)).max(100).optional().describe(FIELD.markets),
  }),
  annotations: WRITE,
  run: (deps, i) => {
    const want = i.markets ? new Set(i.markets.map((m) => m.toLowerCase())) : undefined;
    return withModeOutput(deps, {
      api: async () => {
        const known = await knownOf(deps, { exit: true });
        const r = await deps.api.buildClaims(i.account);
        const { data, market } = await checkedClaims(known, i.account, r, want);
        const extra = { checked: checkedOf(known, market) };
        return { ...claimOutput(data), meta: metaOf(r.meta), extra };
      },
      // D34: one claim(account) per market with claimable(account) above zero, read at one head block.
      chain: async () => {
        const chain = deps.chain as ChainReader;
        const head = await chain.head();
        const found = await claimables(chain, i.account, head, want);
        const calls = found.map((c) => ({
          market: c.market,
          amount: c.amount.toString(),
          ...claimCall(c.market, i.account),
        }));
        return claimOutput({ account: i.account, block: Number(head.number), calls });
      },
    });
  },
});
