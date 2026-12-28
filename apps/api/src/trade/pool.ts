import { housePoolAbi, poolCopy, poolMath } from "@closari/core";
import { type Address, encodeFunctionData, type Hex, isAddressEqual } from "viem";
import type { ApiDeps } from "../deps.ts";
import { ApiError } from "../errors.ts";
import { readsOf } from "../reads.ts";
import { dayBudget, depositState, disclosureNow, isFrozen } from "./deposits.ts";
import { usdgAbi } from "./usdg.ts";

export type DepositInput = {
  kind: "deposit";
  from: Address;
  assets: bigint;
  receiver?: Address;
  /** The caller's own least number of shares; it can only be stricter than the rule. */
  minShares?: bigint;
  /** What the deposit may cost at once, in bps. */
  maxEntryCostBps: number;
};
export type PoolExitInput =
  | {
      kind: "withdrawInstant";
      owner: Address;
      shares: bigint;
      receiver?: Address;
      minAssets?: bigint;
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
    case "withdrawInstant": {
      const { minAssets, ...quote } = await exitTerms(deps, i.shares, i.minAssets);
      return {
        kind: i.kind,
        call: poolCall(pool, "withdrawInstant", [i.shares, i.receiver ?? i.owner, minAssets]),
        minAssets: minAssets.toString(),
        ...quote,
      };
    }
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

/** Without a least amount of the caller's own, one just below what the pool pays now: an exit is never left open. */
async function exitTerms(deps: Pick<ApiDeps, "chain">, shares: bigint, own: bigint | undefined) {
  const p = own === undefined ? await deps.chain.pool() : await deps.chain.pool().catch(() => null);
  const q = p && poolMath.exitQuote(p, shares, p.limits.exitFeeBps);
  const minAssets = own ?? q?.minAssets ?? 0n;
  if (own === undefined && minAssets === 0n)
    throw new ApiError("BAD_REQUEST", {
      field: "shares",
      issue: "too small to be protected by a least amount; give minAssets",
    });
  return { minAssets, expectedAssets: q ? q.assets.toString() : null };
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
  const q = poolMath.depositQuote(p, i.assets, i.maxEntryCostBps);
  // Somebody can push the open markets' prices, wait for a deposit and sell the push back at the depositor's cost.
  if (!q.fair)
    throw new ApiError(
      "DEPOSIT_PRICE_STRETCHED",
      {
        assets: i.assets.toString(),
        worth: q.worth.toString(),
        cost: q.cost.toString(),
        costBps: q.costBps,
        maxEntryCostBps: i.maxEntryCostBps,
        reopensAfter: s.reopensAfter,
      },
      undefined,
      poolCopy.entryCostText(q),
    );
  const minShares = i.minShares && i.minShares > q.minShares ? i.minShares : q.minShares;
  const allowance = deps.client
    ? await readsOf(deps.client).read<bigint>(
        { address: usdg, abi: usdgAbi, functionName: "allowance", args: [i.from, pool] },
        head.number,
      )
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
    expectedShares: q.shares.toString(),
    minShares: minShares.toString(),
    /** What those shares are worth for a withdrawal right after the deposit, before the exit fee. */
    worthAfter: q.worth.toString(),
    entryCost: q.cost.toString(),
    entryCostBps: q.costBps,
    disclosure: disclosureNow(p, await dayBudget(deps.sql), delaySeconds),
  };
}
