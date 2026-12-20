import { housePoolAbi } from "@closari/core";
import {
  type Address,
  encodeAbiParameters,
  encodeFunctionData,
  type Hex,
  keccak256,
  toBytes,
  toHex,
} from "viem";
import type { ApiDeps } from "../deps.ts";
import { ApiError } from "../errors.ts";
import { jsonSafeTyped, RECEIVE_WITH_AUTHORIZATION } from "./intent.ts";
import { type UsdgService, usdgAbi } from "./usdg.ts";

const DEPOSIT_TYPEHASH = keccak256(
  toBytes(
    "ClosariDeposit(address from,uint256 assets,address receiver,uint256 minShares,bytes32 salt)",
  ),
);
export type PoolBuildInput =
  | {
      kind: "deposit";
      from: Address;
      assets: bigint;
      receiver?: Address;
      minShares: bigint;
      deadline?: number;
      salt?: Hex;
    }
  | {
      kind: "withdrawInstant";
      owner: Address;
      shares: bigint;
      receiver?: Address;
      minAssets: bigint;
    }
  | { kind: "requestWithdraw"; owner: Address; shares: bigint; receiver?: Address }
  | { kind: "claimWithdrawal"; receiver: Address };

/** Spec §8.2 pool.build: calldata for each pool action; deposits also as EIP-3009 typed data with the bound nonce. */
export async function buildPool(deps: ApiDeps, i: PoolBuildInput) {
  const pool = deps.contracts.pool;
  const call = (functionName: string, args: readonly unknown[]) => ({
    to: pool,
    data: encodeFunctionData({ abi: housePoolAbi, functionName, args } as never) as Hex,
    value: "0",
  });
  if (i.kind === "withdrawInstant")
    return {
      kind: i.kind,
      call: call("withdrawInstant", [i.shares, i.receiver ?? i.owner, i.minAssets]),
    };
  if (i.kind === "requestWithdraw")
    return { kind: i.kind, call: call("requestWithdraw", [i.shares, i.receiver ?? i.owner]) };
  if (i.kind === "claimWithdrawal")
    return { kind: i.kind, call: call("claimWithdrawal", [i.receiver]) };
  const receiver = i.receiver ?? i.from;
  const head = await deps.chain.head();
  // An authorisation valid before a time already passed could never be used.
  if (i.deadline !== undefined && i.deadline <= head.timestamp)
    throw new ApiError("BAD_REQUEST", {
      field: "deadline",
      issue: "must be after the latest block",
    });
  const deadline = BigInt(i.deadline ?? head.timestamp + 600);
  const salt = (i.salt?.toLowerCase() ?? toHex(crypto.getRandomValues(new Uint8Array(32)))) as Hex;
  const nonce = keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "address" },
        { type: "uint256" },
        { type: "address" },
        { type: "uint256" },
        { type: "bytes32" },
      ],
      [DEPOSIT_TYPEHASH, i.from, i.assets, receiver, i.minShares, salt],
    ),
  );
  const usdg = deps.services.usdg as UsdgService | undefined;
  const allowance = deps.client
    ? await deps.client.readContract({
        address: deps.contracts.usdg,
        abi: usdgAbi,
        functionName: "allowance",
        args: [i.from, pool],
      })
    : 0n;
  return {
    kind: i.kind,
    call: call("deposit", [i.assets, receiver, i.minShares]),
    approve:
      allowance < i.assets
        ? {
            to: deps.contracts.usdg,
            data: encodeFunctionData({
              abi: usdgAbi,
              functionName: "approve",
              args: [pool, i.assets],
            }),
            spender: pool,
            amount: i.assets.toString(),
          }
        : null,
    authorization: usdg?.eip3009Ready()
      ? {
          typedData: jsonSafeTyped({
            domain: usdg.domain,
            types: { ReceiveWithAuthorization: RECEIVE_WITH_AUTHORIZATION },
            primaryType: "ReceiveWithAuthorization",
            message: {
              from: i.from,
              to: pool,
              value: i.assets,
              validAfter: 0n,
              validBefore: deadline,
              nonce,
            },
          }),
          depositWithAuthorization: {
            to: pool,
            args: [
              i.from,
              i.assets.toString(),
              receiver,
              i.minShares.toString(),
              "0",
              deadline.toString(),
              salt,
            ],
            note: "append v, r and s from the signature",
          },
        }
      : null,
  };
}
