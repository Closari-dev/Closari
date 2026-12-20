import {
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  marketFactoryAbi,
  settlementOracleAbi,
  stockTokenAllowListAbi,
} from "@closari/core";
import { parseAbi } from "viem";

export { ERROR_ABI, withErrors } from "@closari/service";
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
