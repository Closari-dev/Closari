// Unsigned calls for the permissionless exits (spec D31, D34, §8b), encoded locally with the core ABIs. Nothing here
// signs or sends: every call is for the user's own wallet.
import { clsrStakingAbi, housePoolAbi, iLMSRMarketAbi } from "@closari/core";
import { type Address, encodeFunctionData, type Hex } from "viem";
import type { Head } from "./port.ts";
import type { ChainReader } from "./reader.ts";

export type Call = { to: Address; data: Hex; value: "0" };
const call = (to: Address, data: Hex): Call => ({ to, data, value: "0" });

export const claimCall = (market: Address, account: Address) =>
  call(market, encodeFunctionData({ abi: iLMSRMarketAbi, functionName: "claim", args: [account] }));

export const sellCall = (
  market: Address,
  a: { outcome: number; shares: bigint; minNet: bigint; deadline: bigint; builder: Address },
) =>
  call(
    market,
    encodeFunctionData({
      abi: iLMSRMarketAbi,
      functionName: "sell",
      args: [a.outcome, a.shares, a.minNet, a.deadline, a.builder],
    }),
  );

export const claimWithdrawalCall = (pool: Address, receiver: Address) =>
  call(
    pool,
    encodeFunctionData({ abi: housePoolAbi, functionName: "claimWithdrawal", args: [receiver] }),
  );

export const withdrawInstantCall = (
  pool: Address,
  shares: bigint,
  receiver: Address,
  minAssets: bigint,
) =>
  call(
    pool,
    encodeFunctionData({
      abi: housePoolAbi,
      functionName: "withdrawInstant",
      args: [shares, receiver, minAssets],
    }),
  );

export const requestWithdrawCall = (pool: Address, shares: bigint, receiver: Address) =>
  call(
    pool,
    encodeFunctionData({
      abi: housePoolAbi,
      functionName: "requestWithdraw",
      args: [shares, receiver],
    }),
  );

export const unstakeCall = (staking: Address, amount: bigint) =>
  call(
    staking,
    encodeFunctionData({ abi: clsrStakingAbi, functionName: "unstake", args: [amount] }),
  );

/** claimable(account) for each market the account traded in (optionally only `only`), at one block; only those above
 *  zero, in market order. Deferred claims are included: the chain cannot tell them apart. */
export async function claimables(
  reader: ChainReader,
  account: Address,
  head: Head,
  only?: ReadonlySet<string>,
): Promise<{ market: Address; amount: bigint }[]> {
  const markets = (await reader.accountMarkets(account, head)).filter(
    (m) => !only || only.has(m.toLowerCase()),
  );
  const amounts = await Promise.all(
    markets.map((m) =>
      reader.read<bigint>(
        { address: m, abi: iLMSRMarketAbi, functionName: "claimable", args: [account] },
        head,
      ),
    ),
  );
  return markets
    .map((market, i) => ({ market, amount: amounts[i] as bigint }))
    .filter((c) => c.amount > 0n);
}
