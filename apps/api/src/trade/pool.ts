import { housePoolAbi } from "@closari/core";
import { type Address, encodeFunctionData, type Hex } from "viem";

export type PoolBuildInput =
  | {
      kind: "withdrawInstant";
      owner: Address;
      shares: bigint;
      receiver?: Address;
      minAssets: bigint;
    }
  | { kind: "requestWithdraw"; owner: Address; shares: bigint; receiver?: Address }
  | { kind: "claimWithdrawal"; receiver: Address };

/** Spec §8.2 pool.build: calldata for each exit from the pool. A deposit has no builder here: the contract takes one
 *  only from the team's address (M9 H3). */
export function buildPool(pool: Address, i: PoolBuildInput) {
  const call = (functionName: string, args: readonly unknown[]) => ({
    to: pool,
    data: encodeFunctionData({ abi: housePoolAbi, functionName, args } as never) as Hex,
    value: "0",
  });
  switch (i.kind) {
    case "withdrawInstant":
      return {
        kind: i.kind,
        call: call("withdrawInstant", [i.shares, i.receiver ?? i.owner, i.minAssets]),
      };
    case "requestWithdraw":
      return { kind: i.kind, call: call("requestWithdraw", [i.shares, i.receiver ?? i.owner]) };
    case "claimWithdrawal":
      return { kind: i.kind, call: call("claimWithdrawal", [i.receiver]) };
  }
}
