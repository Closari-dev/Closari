import { housePoolAbi, poolCopy } from "@closari/core";
import { type Address, encodeFunctionData, type Hex, isAddressEqual } from "viem";
import type { ApiDeps } from "../deps.ts";
import { ApiError } from "../errors.ts";
import { DEAD_SHARES, dayBudget, depositState, isFrozen } from "./deposits.ts";
import { usdgAbi } from "./usdg.ts";

export type DepositInput = {
  kind: "deposit";
  from: Address;
  assets: bigint;
  receiver?: Address;
  minShares?: bigint;
  slippageBps: number;
};
export type PoolExitInput =
  | {
      kind: "withdrawInstant";
      owner: Address;
      shares: bigint;
      receiver?: Address;
      minAssets: bigint;
    }
  | { kind: "requestWithdraw"; owner: Address; shares: bigint; receiver?: Address }
  | { kind: "claimWithdrawal"; receiver: Address };

const poolCall = (pool: Address, functionName: string, args: readonly unknown[]) => ({
  to: pool,
  data: encodeFunctionData({ abi: housePoolAbi, functionName, args } as never) as Hex,
  value: "0",
});

/** Spec §8.2 pool.build: calldata for each exit from the pool. */
export async function buildExit(deps: Pick<ApiDeps, "contracts" | "chain">, i: PoolExitInput) {
  const { pool } = deps.contracts;
  switch (i.kind) {
    case "withdrawInstant":
      return {
        kind: i.kind,
        call: poolCall(pool, "withdrawInstant", [i.shares, i.receiver ?? i.owner, i.minAssets]),
      };
    case "requestWithdraw": {
      // An exit is built also when the chain cannot be read: then the contract is the one that refuses.
      const p = await deps.chain.pool().catch(() => null);
      if (p && p.minRequest !== null && p.totalSupply > 0n) {
        const value = (i.shares * p.navInstant) / p.totalSupply;
        if (value < p.minRequest)
          throw new ApiError("WITHDRAW_REQUEST_TOO_SMALL", {
            min: p.minRequest.toString(),
            value: value.toString(),
          });
      }
      return {
        kind: i.kind,
        call: poolCall(pool, "requestWithdraw", [i.shares, i.receiver ?? i.owner]),
      };
    }
    case "claimWithdrawal":
      return { kind: i.kind, call: poolCall(pool, "claimWithdrawal", [i.receiver]) };
  }
}

/** A deposit: calldata with an exact approval. What the contract would refuse now is refused here, with the reason; what the
 *  depositor has to read comes with it. */
export async function buildDeposit(deps: ApiDeps, i: DepositInput) {
  const { pool, usdg } = deps.contracts;
  const [p, head, team, delaySeconds] = await Promise.all([
    deps.chain.pool(),
    deps.chain.head(),
    // Not read: then the caller is held to the rules for everybody.
    deps.chain.depositor().catch(() => null),
    deps.chain.minDelay().catch(() => null),
  ]);
  const s = await depositState(deps.sql, p, head.timestamp);
  if (team === null || !isAddressEqual(team, i.from)) {
    if (s.cap === null || s.room === null) throw new ApiError("UPSTREAM_RPC");
    if (s.status === "closed") throw new ApiError("DEPOSITS_CLOSED");
    const min = deps.cfg.poolMinDeposit;
    if (i.assets < min) throw new ApiError("DEPOSIT_TOO_SMALL", { min: min.toString() });
    if (!isFrozen(p, head.timestamp) && i.assets > s.room)
      throw new ApiError("DEPOSIT_CAP_REACHED", { cap: s.cap.toString(), room: s.room.toString() });
  }
  if (isFrozen(p, head.timestamp))
    throw new ApiError("DEPOSITS_FROZEN", {
      freezeFrom: s.freezeFrom,
      reopensAfter: s.reopensAfter,
    });
  let expected = 0n;
  if (p.totalSupply === 0n) expected = i.assets - DEAD_SHARES;
  else if (p.navDeposit > 0n) expected = (i.assets * p.totalSupply) / p.navDeposit;
  const minShares = i.minShares ?? (expected * (10_000n - BigInt(i.slippageBps))) / 10_000n;
  if (expected <= 0n || minShares === 0n)
    throw new ApiError("BAD_REQUEST", {
      field: "assets",
      issue: "too small to be protected by a least number of shares",
    });
  const allowance = deps.client
    ? await deps.client.readContract({
        address: usdg,
        abi: usdgAbi,
        functionName: "allowance",
        args: [i.from, pool],
      })
    : 0n;
  const receiver = i.receiver ?? i.from;
  const approval = { abi: usdgAbi, functionName: "approve", args: [pool, i.assets] } as const;
  return {
    kind: i.kind,
    call: poolCall(pool, "deposit", [i.assets, receiver, minShares]),
    approve:
      allowance < i.assets
        ? {
            to: usdg,
            data: encodeFunctionData(approval),
            spender: pool,
            amount: i.assets.toString(),
          }
        : null,
    expectedShares: expected.toString(),
    minShares: minShares.toString(),
    disclosure: poolCopy.poolDisclosure({
      dayBudget: await dayBudget(deps.sql),
      maxReservedBps: p.limits.maxReservedBps,
      delaySeconds,
    }),
  };
}
