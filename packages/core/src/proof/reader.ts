// A ChainReader over a viem public client: proxy reads for levels 2 and 3, token state for level 3 (archive RPC).
import { type Address, type PublicClient, parseAbi } from "viem";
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
      } catch {
        return null;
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
      } catch {
        return null;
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
