// What the API answers to a request to build something, for the tests: the signature requests and the intent come from the
// API's own code (apps/api/src/trade/intent.ts), the arithmetic is that of its build.ts and quote.ts.
import { iLMSRMarketAbi } from "@closari/core";
import { COIN, DEPLOYED } from "@closari/core/chain";
import { EXPECTED_WITNESS_TYPE_STRING } from "@closari/core/guard";
import { type Address, encodeFunctionData, erc20Abi, type Hex, zeroAddress } from "viem";
import {
  eip3009TypedData,
  type Intent,
  intentHash,
  intentJson,
  jsonSafeTyped,
  PERMIT2,
  permit2TypedData,
} from "../../api/src/trade/intent.ts";
import type { BuildBody, PoolWithdrawBody } from "../src/api/client.ts";
import type { BuildResult, ClaimsBuild } from "../src/api/types.ts";
import {
  claimCall,
  claimWithdrawalCall,
  requestWithdrawCall,
  withdrawInstantCall,
} from "../src/chain/calls.ts";
import { env, type Route } from "./support.ts";

export const BLOCK_TS = 1_795_610_000;
export const HALT_TS = 1_795_617_000; // Wed 2026-11-25 09:30 ET
export type World = { chainId: number; usdc: Address; coin: { name: string; version: string } };
export const ON_BASE: World = { chainId: 8453, usdc: COIN.address, coin: COIN.eip712 };

/** The API's answer to POST /v1/trades/build. `allowance`: enough is approved already. */
export function honestTrade(
  body: BuildBody,
  o: { world?: World; approved?: boolean; salt?: Hex } = {},
): BuildResult {
  const w = o.world ?? ON_BASE;
  const shares = BigInt(body.shares);
  const buy = body.side === "buy";
  const gross = (shares * 6_241n) / 10_000n;
  const fee = (gross * 50n + 9_999n) / 10_000n;
  const total = buy ? gross + fee : gross - fee;
  const slip = BigInt(body.slippageBps ?? 50);
  const follows = buy
    ? (total * (10_000n + slip) + 9_999n) / 10_000n
    : (total * (10_000n - slip)) / 10_000n;
  const own = buy ? body.maxTotal : body.minNet;
  const t: Intent = {
    market: body.market,
    owner: body.owner,
    outcome: body.outcome,
    shares,
    maxTotal: own === undefined ? follows : BigInt(own),
    deadline: BigInt(Math.min(body.deadline ?? BLOCK_TS + 120, HALT_TS - 1)),
    builder: body.builder ?? zeroAddress,
    salt: o.salt ?? `0x${"5a".repeat(32)}`,
  };
  const mode = !buy ? "direct" : body.mode === "auto" ? "eip3009" : body.mode;
  const domain = { ...w.coin, chainId: w.chainId, verifyingContract: w.usdc };
  const typed =
    mode === "eip3009"
      ? eip3009TypedData(domain, t)
      : mode === "permit2"
        ? permit2TypedData(w.chainId, w.usdc, t)
        : null;
  const spender = mode === "permit2" ? PERMIT2 : t.market;
  return {
    intentId: intentHash(t),
    mode,
    intent: intentJson(t) as BuildResult["intent"],
    quote: {
      block: 121,
      blockTs: BLOCK_TS,
      side: body.side,
      outcome: body.outcome,
      shares: shares.toString(),
      gross: gross.toString(),
      fee: fee.toString(),
      total: total.toString(),
      avgPriceWad: ((gross * 10n ** 18n) / shares).toString(),
      pricesWad: ["376000000000000000", "624000000000000000"],
      priceAfterWad: ["372000000000000000", "628000000000000000"],
      priceAfterSource: "offchain",
      discountBps: 0,
      rampActive: false,
      haltTs: HALT_TS,
    },
    typedData: typed && (jsonSafeTyped(typed) as BuildResult["typedData"]),
    witnessTypeString: mode === "permit2" ? EXPECTED_WITNESS_TYPE_STRING : null,
    direct: {
      to: t.market,
      data: encodeFunctionData({
        abi: iLMSRMarketAbi,
        functionName: buy ? "buy" : "sell",
        args: [t.outcome, t.shares, t.maxTotal, t.deadline, t.builder],
      }),
      value: "0",
      gas: "312500",
    },
    approve:
      !buy || mode === "eip3009" || o.approved
        ? null
        : {
            to: w.usdc,
            spender,
            amount: t.maxTotal.toString(),
            data: encodeFunctionData({
              abi: erc20Abi,
              functionName: "approve",
              args: [spender, t.maxTotal],
            }),
          },
    fundsChecked: true,
    gasSource: "estimate",
  };
}

export const honestClaims = (
  account: Address,
  items: readonly { market: Address; amount: string }[],
): ClaimsBuild => ({
  account,
  calls: items.map((c) => ({ ...c, ...claimCall(c.market, account) })),
});

type PoolBody = PoolWithdrawBody | { kind: "claimWithdrawal"; receiver: Address };
export function honestPool(body: PoolBody, pool: Address = DEPLOYED.pool) {
  if (body.kind === "claimWithdrawal")
    return { kind: body.kind, call: claimWithdrawalCall(pool, body.receiver) };
  const shares = BigInt(body.shares);
  const receiver = body.receiver ?? body.owner;
  return body.kind === "requestWithdraw"
    ? { kind: body.kind, call: requestWithdrawCall(pool, shares, receiver) }
    : {
        kind: body.kind,
        call: withdrawInstantCall(pool, shares, receiver, BigInt(body.minAssets)),
        minAssets: body.minAssets,
        expectedAssets: body.minAssets,
      };
}

/** The API's own routes; `change` stands for an API that answers something else. */
export const tradeRoute = (change: (b: BuildResult) => unknown = (b) => b): Route => ({
  method: "POST",
  path: "/v1/trades/build",
  body: (b: unknown) => env(change(honestTrade(b as BuildBody))),
});
export const poolRoute = (pool?: Address): Route => ({
  method: "POST",
  path: "/v1/pool/build",
  body: (b: unknown) => env(honestPool(b as PoolBody, pool)),
});
