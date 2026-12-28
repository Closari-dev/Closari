import { housePoolAbi } from "@closari/core";
import type { Address } from "viem";
import { z } from "zod";
import { ApiFailure, CLIENT_MESSAGES } from "../api/client.ts";
import type { IntentRecord, Meta } from "../api/types.ts";
import {
  claimables,
  claimWithdrawalCall,
  requestWithdrawCall,
  unstakeCall,
  withdrawInstantCall,
} from "../chain/calls.ts";
import { type ChainReader, instantWithdrawQuote } from "../chain/reader.ts";
import { checkedOf, checkedPoolCall, knownOf, metaOf, refuse } from "../check.ts";
import {
  CHAIN_REVERTED,
  EXIT_TABLE,
  FIELD,
  INTENT_NEXT,
  type IntentStatus,
  MCP_MESSAGES,
  MODE_REASON_API_DOWN,
  MODE_REASON_API_DOWN_RECENT,
  plural,
  RECOVERY_TEXT,
  SAFETY_NETS,
} from "../copy.ts";
import { ToolInputError } from "../errors.ts";
import { isApiDown, type Mode, tagMode, withModeOutput } from "../mode.ts";
import { fromUnits, toBase, toUnits, UNITS_RE, usdg } from "../units.ts";
import {
  defineTool,
  nowOf,
  READ,
  type ToolDeps,
  type ToolOutput,
  WRITE,
  zAddress,
  zAmount,
  zHex32,
} from "./define.ts";

export type { IntentStatus } from "../copy.ts";

/** Spec §8a: the rules are checked in this order and the earliest that matches decides. `executed` means only that
 *  the nonce is used; null means that the API cannot say yet. The statuses after that lead to a new order, so they wait for an
 *  answer. An order that its owner sends (mode direct) uses no nonce, and the API never has an answer for it. */
export function intentStatusOf(r: IntentRecord, now: number): IntentStatus {
  const s = r.relay?.status;
  if (s === "mined") return "MINED";
  if (s === "sent") return "SENT";
  if (s === "superseded" || r.executed === true) return "SUPERSEDED";
  // A purged record (deadline null) is past its deadline: the API purges only after it.
  const isOver = r.deadline === null || r.deadline <= now;
  const isNotKnown = r.executed === null && r.mode !== "direct";
  if (isNotKnown && (s !== undefined || r.modeCurrent === false || isOver)) return "NOT_KNOWN_YET";
  if (s === "reverted") return "REVERTED";
  if (s === "dropped") return "DROPPED";
  if (r.modeCurrent === false) return "MODE_CHANGED";
  if (isOver) return "EXPIRED";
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
      if (r.data.intentId.toLowerCase() !== i.intentId) refuse("intentId");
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
  run: (deps, i) =>
    withModeOutput(deps, {
      api: async () => {
        const { api } = deps;
        const a = await api.account(i.receiver);
        const owed = a.data.lp?.owedWithdrawal;
        if (owed === undefined)
          throw new ApiFailure("API_BAD_RESPONSE", CLIENT_MESSAGES.API_BAD_RESPONSE, 200);
        const queued = a.data.queuedRequests ?? [];
        if (BigInt(owed) === 0n)
          return {
            summary: RECOVERY_TEXT.noLpOwed,
            data: { receiver: i.receiver, owedWithdrawal: "0", queuedRequests: queued },
            meta: a.meta,
            ...(queued.length ? { nextSteps: [RECOVERY_TEXT.lpQueueWait] } : {}),
          };
        const known = await knownOf(deps, { exit: true });
        const c = await api.buildPoolClaim(i.receiver);
        const mine = claimWithdrawalCall(known.pool, i.receiver);
        const call = checkedPoolCall(known, mine, "claimWithdrawal", c);
        const extra = { checked: checkedOf(known) };
        return { ...lpClaimOutput(i.receiver, owed, call, metaOf(c.meta)), extra };
      },
      // D34: owedWithdrawal(receiver) from the pool; claimWithdrawal(receiver) encoded here when it is above zero.
      chain: async () => {
        const p = await (deps.chain as ChainReader).pool(i.receiver);
        if (p.owedWithdrawal === 0n)
          return {
            summary: RECOVERY_TEXT.noLpOwed,
            data: { receiver: i.receiver, owedWithdrawal: "0", block: Number(p.block) },
            ...(p.maturedQueuePending ? { nextSteps: [RECOVERY_TEXT.processQueue] } : {}),
          };
        const call = { kind: "claimWithdrawal", call: claimWithdrawalCall(p.pool, i.receiver) };
        return lpClaimOutput(i.receiver, p.owedWithdrawal.toString(), call);
      },
    }),
});

function lpClaimOutput(receiver: Address, owed: string, call: unknown, meta?: Meta): ToolOutput {
  return {
    summary: `${usdg(owed)} LP payout owed; send claimWithdrawal(${receiver}).`,
    data: { receiver, owedWithdrawal: owed, call },
    ...(meta ? { meta } : {}),
    display: { owed: usdg(owed) },
    nextSteps: [RECOVERY_TEXT.lpClaimSend],
  };
}

/** The 0.5% floor under the pool's own instant quote, for the default minAssets. */
export const MIN_ASSETS_BPS = 9_950n;
const BPS = 10_000n;
/** LP share decimals: HousePool.decimals() is pure and returns 6, so this is fixed by the contract. It is used only
 *  when neither the chain nor the API gives the value. */
export const LP_DECIMALS = 6;
const POOL_KIND = { instant: "withdrawInstant", queued: "requestWithdraw" } as const;
const uintOf = (v: unknown): bigint | null =>
  typeof v === "string" && /^\d+$/.test(v)
    ? BigInt(v)
    : typeof v === "number" && Number.isSafeInteger(v) && v >= 0
      ? BigInt(v)
      : null;

type LpInput = {
  owner: Address;
  shares: string;
  kind: "instant" | "queued";
  receiver?: Address;
  minAssets?: string;
};

function lpOutput(
  i: LpInput,
  o: {
    kind: "withdrawInstant" | "requestWithdraw";
    call: unknown;
    shares: bigint;
    decimals: number;
    decimalsNote: string;
    minAssets?: bigint;
    expected?: { gross: bigint; fee: bigint; assets: bigint };
    block?: bigint;
    meta?: Meta;
  },
): ToolOutput {
  const receiver = i.receiver ?? i.owner;
  const sharesText = fromUnits(o.shares, o.decimals);
  const elsewhere =
    receiver.toLowerCase() === i.owner.toLowerCase()
      ? null
      : RECOVERY_TEXT.lpOtherReceiver(receiver, i.owner);
  const built =
    o.kind === "withdrawInstant"
      ? `Built an instant LP withdrawal of ${sharesText} shares for at least ${usdg(o.minAssets ?? 0n)}, paid to ${receiver}.`
      : `Built a queued LP withdrawal request of ${sharesText} shares, paid to ${receiver} in queue order.`;
  return {
    summary: elsewhere ? `${elsewhere} ${built}` : built,
    data: {
      kind: o.kind,
      call: o.call,
      owner: i.owner,
      receiver,
      shares: o.shares.toString(),
      decimals: o.decimals,
      ...(o.minAssets !== undefined ? { minAssets: o.minAssets.toString() } : {}),
      ...(o.expected
        ? {
            quote: {
              gross: o.expected.gross.toString(),
              fee: o.expected.fee.toString(),
              assets: o.expected.assets.toString(),
            },
          }
        : {}),
      ...(o.block !== undefined ? { block: Number(o.block) } : {}),
    },
    ...(o.meta ? { meta: o.meta } : {}),
    display: {
      shares: `${sharesText} LP shares`,
      ...(o.minAssets !== undefined ? { minAssets: usdg(o.minAssets) } : {}),
      ...(o.expected
        ? { expectedAssets: usdg(o.expected.assets), exitFee: usdg(o.expected.fee) }
        : {}),
      decimals: o.decimalsNote,
    },
    nextSteps: [
      ...(elsewhere ? [elsewhere] : []),
      RECOVERY_TEXT.lpSend,
      ...(o.kind === "requestWithdraw" ? [RECOVERY_TEXT.lpQueued] : []),
    ],
  };
}

export const buildLpWithdraw = defineTool({
  name: "closari_build_lp_withdraw",
  input: z.object({
    owner: zAddress(FIELD.lpOwner),
    shares: z.string().regex(UNITS_RE).describe(FIELD.lpShares),
    kind: z.enum(["instant", "queued"]).describe(FIELD.lpKind),
    receiver: zAddress(FIELD.receiver).optional(),
    minAssets: zAmount(FIELD.minAssets).optional(),
  }),
  annotations: WRITE,
  async run(deps, i) {
    if (i.kind === "queued" && i.minAssets !== undefined)
      throw new ToolInputError(
        "minAssets",
        "is for instant withdrawals; a queued request has none",
      );
    const minIn =
      i.minAssets !== undefined ? toBase("minAssets", i.minAssets, { positive: true }) : undefined;
    const kind = POOL_KIND[i.kind];
    return withModeOutput(deps, {
      // M5a pool.build. Never geofenced: exits stay open.
      api: async () => {
        const pool = await deps.api.pool();
        const pd = (pool.data ?? {}) as Record<string, unknown>;
        const { decimals, decimalsNote } = await lpDecimals(deps.chain, pd);
        const shares = toUnits("shares", i.shares, decimals, { positive: true });
        const receiver = i.receiver ?? i.owner;
        const known = await knownOf(deps, { exit: true });
        const base = {
          owner: i.owner,
          shares: shares.toString(),
          ...(i.receiver ? { receiver: i.receiver } : {}),
        };
        let minAssets: bigint | undefined;
        if (kind === "withdrawInstant") {
          minAssets = minIn ?? defaultMinFromApi(pd, shares);
        }
        const r = await deps.api.buildPoolWithdraw(
          kind === "withdrawInstant"
            ? { kind, ...base, minAssets: (minAssets as bigint).toString() }
            : { kind, ...base },
        );
        const mine =
          minAssets === undefined
            ? requestWithdrawCall(known.pool, shares, receiver)
            : withdrawInstantCall(known.pool, shares, receiver, minAssets);
        const { call } = checkedPoolCall(known, mine, kind, r);
        const out = lpOutput(i, {
          ...{ kind, call, shares, decimals, decimalsNote, minAssets, meta: metaOf(r.meta) },
        });
        return { ...out, extra: { checked: checkedOf(known) } };
      },
      // Encoded here from the pool's state at one block; the default minAssets is the pool's own instant quote
      // (HousePool.withdrawInstant's arithmetic, exit fee included) less 0.5%.
      chain: async () => {
        const p = await (deps.chain as ChainReader).pool(i.owner);
        const shares = toUnits("shares", i.shares, p.decimals, { positive: true });
        if (shares > p.balance)
          throw new ToolInputError(
            "shares",
            `the owner holds ${fromUnits(p.balance, p.decimals)} LP shares`,
          );
        const receiver = i.receiver ?? i.owner;
        const common = {
          shares,
          decimals: p.decimals,
          decimalsNote: RECOVERY_TEXT.lpDecimalsChain,
          block: p.block,
        };
        if (kind === "requestWithdraw")
          return lpOutput(i, {
            kind,
            call: requestWithdrawCall(p.pool, shares, receiver),
            ...common,
          });
        const q = instantWithdrawQuote(p, shares);
        if (!q.fits)
          throw new ApiFailure(
            "SIMULATION_REVERTED",
            CHAIN_REVERTED,
            0,
            { error: "InsufficientFreeCash" },
            undefined,
            RECOVERY_TEXT.instantShort,
          );
        if (minIn !== undefined && minIn > q.assets)
          throw new ToolInputError(
            "minAssets",
            `is above what the pool pays now: ${usdg(q.assets)}`,
          );
        const minAssets = minIn ?? floorOf(q.assets);
        return lpOutput(i, {
          kind,
          call: withdrawInstantCall(p.pool, shares, receiver, minAssets),
          minAssets,
          expected: q,
          ...common,
        });
      },
    });
  },
});

/** The default minimum: the quote less 0.5%. A quote, or a minimum, of zero cannot protect the call (D34): refused. */
function floorOf(quoted: bigint): bigint {
  const min = (quoted * MIN_ASSETS_BPS) / BPS;
  if (quoted === 0n || min === 0n) throw new ToolInputError("shares", RECOVERY_TEXT.tooSmall);
  return min;
}

/** limits().exitFeeBps from the API's pool response: an object with exitFeeBps, or the contract's tuple
 *  (maxBudgetBps, maxReservedBps, exitFeeBps) as an array. Null when it is not there. */
export function exitFeeOf(limits: unknown): bigint | null {
  if (Array.isArray(limits)) return limits.length > 2 ? uintOf(limits[2]) : null;
  if (limits && typeof limits === "object")
    return uintOf((limits as Record<string, unknown>).exitFeeBps);
  return null;
}

/** API mode's default minAssets: the contract's arithmetic on the pool response's navInstant, totalSupply and exit
 *  fee, less 0.5%. Any of them unknown (a fee is never taken as zero): minAssets must be given. */
function defaultMinFromApi(pd: Record<string, unknown>, shares: bigint): bigint {
  const nav = uintOf(pd.navInstant);
  const supply = uintOf(pd.totalSupply);
  const feeBps = exitFeeOf(pd.limits);
  if (nav === null || supply === null || supply === 0n || feeBps === null)
    throw new ToolInputError("minAssets", RECOVERY_TEXT.minAssetsNeeded);
  const gross = (shares * nav) / supply;
  const fee = (gross * feeBps + BPS - 1n) / BPS;
  return floorOf(gross - fee);
}

/** The longest wait for the pool's decimals() in API mode; past it the API's value is used. */
export const LP_DECIMALS_TIMEOUT_MS = 2_000;

/** LP share decimals in API mode: read on chain when the chain is configured, else the API's pool response, else
 *  the contract's fixed 6. A chain that cannot be read, or does not answer within LP_DECIMALS_TIMEOUT_MS, does not
 *  fail or hold up the API path. */
async function lpDecimals(
  chain: ChainReader | null,
  pd: Record<string, unknown>,
): Promise<{ decimals: number; decimalsNote: string }> {
  if (chain) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = (async () => {
      const { pool } = await chain.contracts();
      return chain.read<number>(
        { address: pool, abi: housePoolAbi, functionName: "decimals" },
        await chain.head(),
      );
    })();
    read.catch(() => {}); // a late failure after the timeout is dropped
    try {
      const d = await Promise.race([
        read,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("timeout")), LP_DECIMALS_TIMEOUT_MS);
        }),
      ]);
      return { decimals: Number(d), decimalsNote: RECOVERY_TEXT.lpDecimalsChain };
    } catch {
      // fall through to the API's value
    } finally {
      clearTimeout(timer);
    }
  }
  // The contract's code fixes them, so another value would only mean another amount of shares than the caller asked for.
  if (pd.decimals === LP_DECIMALS)
    return { decimals: LP_DECIMALS, decimalsNote: RECOVERY_TEXT.lpDecimalsApi };
  if (pd.decimals !== undefined) refuse("pool.decimals");
  return { decimals: LP_DECIMALS, decimalsNote: RECOVERY_TEXT.lpDecimalsDefault };
}

export const buildUnstake = defineTool({
  name: "closari_build_unstake",
  input: z.object({
    account: zAddress(FIELD.staker),
    amount: z.string().regex(UNITS_RE).describe(FIELD.stakeAmount),
  }),
  annotations: WRITE,
  // Chain only (D32): it runs on the chain in every mode and reports mode recovery; no API endpoint exists for it.
  run: (deps, i) =>
    withModeOutput(deps, {
      chain: async () => {
        const s = await (deps.chain as ChainReader).staking(i.account);
        if (!s) throw new ApiFailure("STAKING_NOT_OPEN", MCP_MESSAGES.STAKING_NOT_OPEN, 0);
        const amount = toUnits("amount", i.amount, s.decimals, { positive: true });
        const staked = s.mature + s.pending;
        if (amount > staked)
          throw new ToolInputError(
            "amount",
            `is more than the stake: ${fromUnits(staked, s.decimals)} CLSR (mature plus pending)`,
          );
        // unstake takes the pending lot before the mature lot.
        const fromMature = amount > s.pending ? amount - s.pending : 0n;
        const fmt = (v: bigint) => `${fromUnits(v, s.decimals)} CLSR`;
        return {
          summary: `Built unstake of ${fmt(amount)} for ${i.account}.`,
          data: {
            account: i.account,
            amount: amount.toString(),
            decimals: s.decimals,
            call: unstakeCall(s.staking, amount),
            stake: { mature: s.mature.toString(), pending: s.pending.toString() },
            block: Number(s.block),
          },
          display: {
            amount: fmt(amount),
            fromPending: fmt(amount - fromMature),
            fromMature: fmt(fromMature),
            mature: fmt(s.mature),
            pending: fmt(s.pending),
          },
          nextSteps: [RECOVERY_TEXT.unstakeSend],
        };
      },
    }),
});

/** A short timeout for the API check of closari_recovery_info. */
export const PROBE_TIMEOUT_MS = 3_000;

type ApiCheck = { checked: boolean; answers: boolean | null; code?: string; note?: string };

async function checkApi(deps: ToolDeps): Promise<ApiCheck> {
  if (deps.cfg.mode === "recovery")
    return { checked: false, answers: null, note: RECOVERY_TEXT.apiSkipped };
  try {
    await deps.api.probe(Math.min(PROBE_TIMEOUT_MS, deps.cfg.timeoutMs));
    return { checked: true, answers: true };
  } catch (e) {
    // An error the API itself sent is an answer; down means unreachable, timed out or a gateway answering for it.
    const code = e instanceof ApiFailure ? e.code : "INTERNAL";
    return { checked: true, answers: !isApiDown(e), code };
  }
}

function effectiveMode(deps: ToolDeps, api: ApiCheck): { mode: Mode; why: string } {
  if (deps.cfg.mode === "recovery") return { mode: "recovery", why: RECOVERY_TEXT.modeRecovery };
  if (deps.cfg.mode === "api") return { mode: "api", why: RECOVERY_TEXT.modeApi };
  if (deps.chain && deps.breaker.isOpen(nowOf(deps)))
    return { mode: "recovery", why: MODE_REASON_API_DOWN_RECENT };
  if (api.answers) return { mode: "api", why: RECOVERY_TEXT.modeAutoUp };
  return deps.chain
    ? { mode: "recovery", why: MODE_REASON_API_DOWN }
    : { mode: "api", why: RECOVERY_TEXT.modeAutoDownNoChain };
}

async function chainInfo(chain: ChainReader, account?: Address) {
  const [chainId, contracts] = await Promise.all([chain.chainId(), chain.contracts()]);
  await chain.markets(); // brings the scanned range up to the head
  const base = { configured: true, reachable: true, chainId, contracts, scanned: chain.scanned() };
  if (!account) return { base, account: null };
  const head = await chain.head();
  const [claims, pool, staking] = await Promise.all([
    claimables(chain, account, head),
    chain.pool(account, head),
    chain.staking(account, head),
  ]);
  return {
    base,
    account: {
      account,
      block: Number(head.number),
      claimable: claims.map((c) => ({ market: c.market, amount: c.amount.toString() })),
      lp: {
        balance: pool.balance.toString(),
        decimals: pool.decimals,
        owedWithdrawal: pool.owedWithdrawal.toString(),
        instantAvailable: pool.instantAvailable.toString(),
      },
      staking: {
        open: staking !== null,
        decimals: staking?.decimals ?? null,
        mature: (staking?.mature ?? 0n).toString(),
        pending: (staking?.pending ?? 0n).toString(),
      },
    },
  };
}

export const recoveryInfo = defineTool({
  name: "closari_recovery_info",
  input: z.object({ account: zAddress(FIELD.infoAccount).optional() }),
  annotations: READ,
  // A chain-only tool (D32): mode recovery in every mode. It still answers without the chain, to say what is missing.
  async run(deps, i) {
    try {
      return await infoOf(deps, i.account);
    } catch (e) {
      throw tagMode(e, { mode: "recovery" });
    }
  },
});

async function infoOf(deps: ToolDeps, forAccount?: Address): Promise<ToolOutput> {
  const api = await checkApi(deps);
  const effective = effectiveMode(deps, api);
  let chain: Record<string, unknown> = { configured: false };
  let account: Awaited<ReturnType<typeof chainInfo>>["account"] = null;
  const steps: string[] = [];
  if (!deps.chain) steps.push(RECOVERY_TEXT.chainMissing);
  else
    try {
      const c = await chainInfo(deps.chain, forAccount);
      chain = c.base;
      account = c.account;
    } catch (e) {
      chain = {
        configured: true,
        reachable: false,
        code: e instanceof ApiFailure ? e.code : "CHAIN_UNAVAILABLE",
      };
      steps.push(RECOVERY_TEXT.chainDown);
    }
  const data = {
    principle: RECOVERY_TEXT.principle,
    configuredMode: deps.cfg.mode,
    effectiveMode: effective.mode,
    why: effective.why,
    api,
    chain,
    exits: EXIT_TABLE,
    safetyNets: SAFETY_NETS,
    notes: [
      RECOVERY_TEXT.heldUntilResult,
      RECOVERY_TEXT.poolExits,
      RECOVERY_TEXT.claimMany,
      RECOVERY_TEXT.deferredNote,
    ],
    ...(forAccount ? { account } : {}),
  };
  const summary = [
    `Configured mode ${deps.cfg.mode}; in effect ${effective.mode} (${effective.why}).`,
    `Chain ${deps.chain ? (chain.reachable ? "readable" : "not readable") : "not configured"}.`,
    account ? exitSummary(account) : "",
  ]
    .filter(Boolean)
    .join(" ");
  return {
    summary,
    data,
    ...(account ? { display: accountDisplay(account) } : {}),
    ...(steps.length ? { nextSteps: steps } : {}),
    mode: "recovery",
  };
}

type AccountExits = NonNullable<Awaited<ReturnType<typeof chainInfo>>["account"]>;
function exitSummary(a: AccountExits): string {
  const claim = a.claimable.reduce((s, c) => s + BigInt(c.amount), 0n);
  const { mature, pending, decimals } = a.staking;
  const stake =
    decimals === null
      ? `. ${MCP_MESSAGES.STAKING_NOT_OPEN}`
      : ` and has ${fromUnits(BigInt(mature) + BigInt(pending), decimals)} CLSR staked.`;
  return `${a.account} can claim ${usdg(claim)} in ${plural(a.claimable.length, "market", "markets")}, is owed ${usdg(a.lp.owedWithdrawal)} by the pool, holds ${fromUnits(a.lp.balance, a.lp.decimals)} LP shares${stake}`;
}
function accountDisplay(a: AccountExits) {
  return {
    claimable: a.claimable.map((c) => ({ market: c.market, amount: usdg(c.amount) })),
    lpOwed: usdg(a.lp.owedWithdrawal),
    lpBalance: `${fromUnits(a.lp.balance, a.lp.decimals)} LP shares`,
    ...(a.staking.decimals === null
      ? { stake: MCP_MESSAGES.STAKING_NOT_OPEN }
      : {
          stakeMature: `${fromUnits(a.staking.mature, a.staking.decimals)} CLSR`,
          stakePending: `${fromUnits(a.staking.pending, a.staking.decimals)} CLSR`,
        }),
  };
}
