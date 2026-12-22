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
/** Node-state and node-health failures: a second guard behind the positive rule below. viem files every JSON-RPC
 *  internal error (-32603) of an eth_call as a ContractFunctionRevertedError carrying the node's message as its
 *  reason, so these must never read as the contract's answer (an absent round). */
const NODE =
  /header .*not found|missing trie node|unknown block|block .*not found|historical state|no state|state (is )?(not available|unavailable)|pruned|deadline exceeded|proof window|timed? ?out|rate limit|too many requests|try again later/i;
const REVERT = /revert/i;
const textOf = (x: unknown): string =>
  x instanceof BaseError
    ? `${x.shortMessage} ${x.details ?? ""}`
    : x instanceof Error
      ? x.message
      : "";

/** The contract's own revert, positively: non-empty revert data (raw or decoded), or a reason that says it reverted
 *  ("execution reverted", as a node answers a revert without data). The error's own message is not read: viem writes
 *  "reverted" into every ContractFunctionRevertedError, node failures included. */
const contractAnswer = (x: ContractFunctionRevertedError): boolean =>
  (x.raw !== undefined && x.raw !== "0x" && x.raw.length > 2) ||
  x.data !== undefined ||
  (x.reason !== undefined && REVERT.test(x.reason));

/** A contract revert or an empty return: the round is absent. Only a ContractFunctionZeroDataError, an
 *  ExecutionRevertedError anywhere in the cause chain, or a ContractFunctionRevertedError with revert data or a revert
 *  reason counts. Anything else (a transport error, a rate limit, any other node message such as "header not found",
 *  a call that ran out of gas or hit the node's gas cap) is not: the caller rethrows it. The GAS and NODE patterns are
 *  a second guard over the whole chain. */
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
    blockNumber: () => client.getBlockNumber({ cacheTime: 0 }),
  };
}
