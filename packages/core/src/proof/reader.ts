// A ChainReader over a viem public client: proxy reads for levels 2 and 3, token state for level 3 (archive RPC).
import {
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  ExecutionRevertedError,
  type PublicClient,
  parseAbi,
} from "viem";
import { iStockTokenAbi } from "../abi/index.ts";
import type { ChainReader, RoundData } from "./chainlink.ts";

const FEED_ABI = parseAbi([
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function getRoundData(uint80 roundId) view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);

const row = (r: readonly [bigint, bigint, bigint, bigint, bigint]): RoundData => ({
  roundId: r[0],
  answer: r[1],
  startedAt: Number(r[2]),
  updatedAt: Number(r[3]),
});

/** Out of gas or a gas cap: viem files "gas required exceeds allowance" under ExecutionRevertedError, and some nodes
 *  answer an eth_call that hit their gas cap with an internal error, which viem reads as a contract revert. Neither is
 *  the contract's answer. */
const GAS =
  /gas required exceeds|out of gas|gas limit|exceeds (the )?(block )?gas|intrinsic gas|gas cap|insufficient gas/i;
/** Node-state and node-health failures. viem files every JSON-RPC internal error (-32603) of an eth_call as a
 *  ContractFunctionRevertedError carrying the node's message as its reason, so "header not found" on a pruned or
 *  lagging node would otherwise read as the contract's answer, an absent round. */
const NODE =
  /header not found|missing trie node|unknown block|block not found|historical state|state (is )?(not available|unavailable)|pruned|timed? ?out|rate limit|too many requests|try again later/i;
const textOf = (x: unknown): string =>
  x instanceof BaseError
    ? `${x.shortMessage} ${x.details ?? ""}`
    : x instanceof Error
      ? x.message
      : "";

/** The contract's own revert: revert data, or a reason the node passed on that names no node failure. */
const contractAnswer = (x: ContractFunctionRevertedError): boolean =>
  (x.raw !== undefined && x.raw !== "0x") || (x.reason !== undefined && x.reason.trim() !== "");

/** A contract revert or an empty return: the round is absent. A transport error, a rate limit, a node-state failure
 *  (header not found, missing trie node, unknown block, state not available or pruned, historical state, block not
 *  found), or a call that ran out of gas (or hit the node's gas cap) is not: the caller rethrows it. */
export function isRevert(e: unknown): boolean {
  if (!(e instanceof BaseError)) return false;
  if (e.walk((x) => GAS.test(textOf(x)) || NODE.test(textOf(x))) !== null) return false;
  return (
    e.walk(
      (x) =>
        (x instanceof ContractFunctionRevertedError && contractAnswer(x)) ||
        x instanceof ContractFunctionZeroDataError ||
        x instanceof ExecutionRevertedError,
    ) !== null
  );
}

/** Feed reads answer null only for a revert and rethrow every other error (the ChainReader contract). */
export function viemChainReader(client: PublicClient, archive: boolean): ChainReader {
  const token = <T>(address: Address, functionName: string, blockNumber: bigint) =>
    client.readContract({
      address,
      abi: iStockTokenAbi,
      functionName,
      blockNumber,
    } as never) as Promise<T>;
  return {
    archive,
    async getRoundData(feed, roundId, block) {
      try {
        return row(
          await client.readContract({
            address: feed,
            abi: FEED_ABI,
            functionName: "getRoundData",
            args: [roundId],
            blockNumber: block,
          }),
        );
      } catch (e) {
        if (isRevert(e)) return null;
        throw e;
      }
    },
    async latestRoundData(feed, block) {
      try {
        return row(
          await client.readContract({
            address: feed,
            abi: FEED_ABI,
            functionName: "latestRoundData",
            blockNumber: block,
          }),
        );
      } catch (e) {
        if (isRevert(e)) return null;
        throw e;
      }
    },
    async tokenState(address, block) {
      const [uiMultiplier, newUIMultiplier, effectiveAt, oraclePaused] = await Promise.all([
        token<bigint>(address, "uiMultiplier", block),
        token<bigint>(address, "newUIMultiplier", block),
        token<bigint>(address, "effectiveAt", block),
        token<boolean>(address, "oraclePaused", block),
      ]);
      return { uiMultiplier, newUIMultiplier, effectiveAt, oraclePaused };
    },
    blockNumber: () => client.getBlockNumber(),
  };
}
