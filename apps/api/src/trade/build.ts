import { gas as gasRules, iLMSRMarketAbi, lMSRMarketAbi } from "@closari/core";
import { jsonb, tsParam } from "@closari/db";
import { hasCode, withErrors } from "@closari/service";
import {
  type Abi,
  type Address,
  encodeFunctionData,
  type Hex,
  type PublicClient,
  parseAbi,
  toHex,
} from "viem";
import type { ApiDeps } from "../deps.ts";
import { ApiError } from "../errors.ts";
import { buildTurn, HEAD_MS, readsOf } from "../reads.ts";
import {
  eip3009TypedData,
  type Intent,
  intentHash,
  intentJson,
  jsonSafeTyped,
  PERMIT2,
  permit2TypedData,
} from "./intent.ts";
import { haltedError, marketMeta, type Quote, quoteAt } from "./quote.ts";
import { revertOf } from "./revert.ts";
import { type UsdgService, usdgAbi } from "./usdg.ts";

export const FALLBACK_GAS = { buy: 600_000n, sell: 500_000n } as const;
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
/** SafeTransferLib's pull failure: the market accepted the trade, the owner's funds or allowance did not. */
const PULL_ERRORS = parseAbi(["error TransferFromFailed()", "error TransferFailed()"]);
const ABI = withErrors([...(lMSRMarketAbi as Abi), ...PULL_ERRORS]);

export type BuildInput = {
  market: Address;
  owner: Address;
  outcome: number;
  side: "buy" | "sell";
  shares: bigint;
  maxTotal?: bigint;
  minNet?: bigint;
  slippageBps: number;
  deadline?: number;
  builder?: Address;
  salt?: Hex;
  mode: "auto" | "eip3009" | "permit2" | "direct";
};
export type BuildResult = {
  intentId: Hex;
  mode: "eip3009" | "permit2" | "direct";
  intent: ReturnType<typeof intentJson>;
  quote: Quote;
  typedData: unknown | null;
  witnessTypeString: string | null;
  direct: { to: Address; data: Hex; value: "0"; gas: string };
  approve: { to: Address; data: Hex; spender: Address; amount: string } | null;
  fundsChecked: boolean;
  gasSource: "estimate" | "fallback";
};

const usdgOf = (deps: ApiDeps) => deps.services.usdg as UsdgService | undefined;
const b = (h: string) => Buffer.from(h.slice(2), "hex");

/** The owner is a contract wallet, or an account that has delegated to one (EIP-7702). */
async function hasOwnCode(client: PublicClient, owner: Address): Promise<boolean> {
  await buildTurn(client);
  return hasCode(client, owner);
}

/** Spec §8.4 build: quote at the pinned block, the intent and its hash, the mode, a simulation of the direct path
 *  from the owner (spec adjustment 13), the gas limit with its margin, and the stored intent. */
export async function buildTrade(deps: ApiDeps, i: BuildInput): Promise<BuildResult> {
  try {
    return await buildOnce(deps, i);
  } catch (e) {
    // The quote is of a head that is up to HEAD_MS old, and the simulation of the newest state. In a small market one trade in
    // between moves the price past the limit. Where the limit is ours, it is made again from a newer quote, once.
    const slipped = e instanceof ApiError && e.details?.error === "Slippage";
    if (!slipped || i.maxTotal !== undefined || i.minNet !== undefined) throw e;
    await Bun.sleep(HEAD_MS + 10);
    return buildOnce(deps, i);
  }
}

async function buildOnce(deps: ApiDeps, i: BuildInput): Promise<BuildResult> {
  const client = deps.client;
  if (!client) throw new ApiError("UPSTREAM_RPC");
  const meta = await marketMeta(deps.sql, i.market);
  const q = await quoteAt(deps, meta, {
    outcome: i.outcome,
    shares: i.shares,
    side: i.side,
    account: i.owner,
  });
  const total = BigInt(q.total);
  const slip = BigInt(i.slippageBps);
  const limit =
    i.side === "buy"
      ? (i.maxTotal ?? (total * (10_000n + slip) + 9_999n) / 10_000n)
      : (i.minNet ?? (total * (10_000n - slip)) / 10_000n);
  const deadline = Math.min(i.deadline ?? q.blockTs + 120, meta.haltTs - 1);
  if (deadline <= q.blockTs) {
    // In the last second before the halt no deadline is left: that is not the caller's mistake.
    if (deadline === meta.haltTs - 1) throw haltedError(meta);
    throw new ApiError("BAD_REQUEST", { field: "deadline" });
  }
  const t: Intent = {
    market: i.market,
    owner: i.owner,
    outcome: i.outcome,
    shares: i.shares,
    maxTotal: limit,
    deadline: BigInt(deadline),
    builder: i.builder ?? ZERO,
    salt: i.salt ?? toHex(crypto.getRandomValues(new Uint8Array(32))),
  };
  const intentId = intentHash(t);
  const usdg = usdgOf(deps);
  let mode: BuildResult["mode"];
  if (i.side === "sell" || i.mode === "direct") mode = "direct";
  else if (await hasOwnCode(client, i.owner)) {
    // USDC asks an account with code whether it signed (ERC-1271), and Permit2 does too. Many such wallets answer no, and the
    // relayer takes none of them, so they are offered the plain purchase.
    if (i.mode !== "auto") throw new ApiError("RELAY_OWNER_CONTRACT");
    mode = "direct";
  } else if (i.mode === "eip3009") {
    if (!usdg?.eip3009Ready())
      throw new ApiError("BAD_REQUEST", { field: "mode", issue: "EIP-3009 is not available" });
    mode = "eip3009";
  } else if (i.mode === "permit2") mode = "permit2";
  else mode = usdg?.eip3009Ready() ? "eip3009" : "permit2";
  const fn = i.side === "buy" ? "buy" : "sell";
  const args = [t.outcome, t.shares, t.maxTotal, t.deadline, t.builder] as const;
  let fundsChecked = true;
  let gas: bigint | null = null;
  const req = { address: i.market, abi: ABI, functionName: fn, args, account: i.owner } as never;
  try {
    await buildTurn(client);
    await client.simulateContract(req);
    await buildTurn(client);
    gas = await client.estimateContractGas(req);
  } catch (e) {
    const name = revertOf(e);
    if (name === "TransferFromFailed" || name === "TransferFailed") fundsChecked = false;
    else if (name === "CorporateActionVisible")
      throw new ApiError("CORPORATE_ACTION_STOP", { market: i.market });
    // The quote was read a block before the halt, and this ran after it.
    else if (name === "Halted") throw haltedError(meta);
    else if (name) throw new ApiError("SIMULATION_REVERTED", { error: name });
    else throw e;
  }
  const gasLimit = gasRules.gasLimit(gas ?? FALLBACK_GAS[i.side], BigInt(deps.cfg.gasMarginBps));
  let approve: BuildResult["approve"] = null;
  if (i.side === "buy" && mode !== "eip3009") {
    const spender = mode === "permit2" ? PERMIT2 : i.market;
    await buildTurn(client);
    const allowance = await client.readContract({
      address: deps.contracts.usdg,
      abi: usdgAbi,
      functionName: "allowance",
      args: [i.owner, spender],
    });
    if (allowance < t.maxTotal)
      approve = {
        to: deps.contracts.usdg,
        spender,
        amount: t.maxTotal.toString(),
        data: encodeFunctionData({
          abi: usdgAbi,
          functionName: "approve",
          args: [spender, t.maxTotal],
        }),
      };
  }
  const typed =
    mode === "eip3009" && usdg?.domain
      ? eip3009TypedData(usdg.domain, t)
      : mode === "permit2"
        ? permit2TypedData(deps.chainId, deps.contracts.usdg, t)
        : null;
  const typedJson = typed ? jsonSafeTyped(typed) : null;
  const witnessTypeString =
    mode === "permit2"
      ? await readsOf(client).read<string>(
          { address: i.market, abi: lMSRMarketAbi, functionName: "WITNESS_TYPE_STRING" },
          BigInt(q.block),
        )
      : null;
  const intent = intentJson(t);
  const sql = deps.sql;
  const [stored] =
    await sql`insert into trade_intents (intent_id, owner, market, mode, intent, typed_data, expires_at)
    values (${b(intentId)}, ${b(t.owner)}, ${b(t.market)}, ${mode}, ${jsonb(sql, intent)},
            ${typedJson ? jsonb(sql, typedJson) : null}, ${tsParam(sql, deadline)})
    on conflict (intent_id) do nothing returning mode`;
  if (!stored) {
    // The same intent id (same fields and salt) was built before: it keeps the mode it was built with.
    const [prev] = await sql<
      { mode: string }[]
    >`select mode from trade_intents where intent_id = ${b(intentId)}`;
    if (prev && prev.mode !== mode)
      throw new ApiError("BAD_REQUEST", {
        field: "mode",
        issue: `this intent was built in ${prev.mode} mode; use a new salt for another mode`,
      });
  }
  return {
    intentId,
    mode,
    intent,
    quote: q,
    typedData: typedJson,
    witnessTypeString,
    direct: {
      to: i.market,
      data: encodeFunctionData({ abi: iLMSRMarketAbi, functionName: fn, args }),
      value: "0",
      gas: gasLimit.toString(),
    },
    approve,
    fundsChecked,
    gasSource: gas === null ? "fallback" : "estimate",
  };
}
