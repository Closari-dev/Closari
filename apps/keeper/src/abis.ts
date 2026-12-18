import {
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  marketFactoryAbi,
  settlementOracleAbi,
  stockTokenAllowListAbi,
} from "@closari/core";
import { type Abi, parseAbi } from "viem";

type AbiError = Extract<Abi[number], { type: "error" }>;

export {
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  marketFactoryAbi,
  settlementOracleAbi,
  stockTokenAllowListAbi,
};

export const aggregatorAbi = parseAbi([
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function getRoundData(uint80 roundId) view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);
/** test/mocks/MockAggregator.sol: permissionless, local chain only. */
export const mockAggregatorAbi = parseAbi([
  "function setRound(uint80 roundId, int256 answer, uint256 updatedAt)",
]);
export const pythFeeAbi = parseAbi([
  "function getUpdateFee(bytes[] updateData) view returns (uint256)",
]);
/** test/mocks/MockUSDG.sol is not in core; the end-to-end test adds its own ABI. */

const ALL: readonly Abi[] = [
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  marketFactoryAbi,
  settlementOracleAbi,
  stockTokenAllowListAbi,
];

const sig = (e: AbiError) => `${e.name}(${e.inputs.map((i) => i.type).join(",")})`;

/** Every custom error of every contract the keeper calls, one entry per signature, so a revert bubbled from an inner
 *  call (a market inside settleMarkets, the pool inside sweep) still decodes. */
export const ERROR_ABI: AbiError[] = (() => {
  const seen = new Map<string, AbiError>();
  for (const abi of ALL)
    for (const item of abi)
      if (item.type === "error" && !seen.has(sig(item))) seen.set(sig(item), item);
  return [...seen.values()];
})();

export function withErrors(abi: Abi): Abi {
  const have = new Set(abi.filter((i): i is AbiError => i.type === "error").map(sig));
  return [...abi, ...ERROR_ABI.filter((e) => !have.has(sig(e)))];
}
