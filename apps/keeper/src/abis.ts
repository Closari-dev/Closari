import {
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  iStockTokenAbi,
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
  iStockTokenAbi,
  marketFactoryAbi,
  settlementOracleAbi,
  stockTokenAllowListAbi,
};

/** Every read goes through the asset's Chainlink proxy (spec §4.2). */
export const aggregatorAbi = parseAbi([
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function getRoundData(uint80 roundId) view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);
/** contracts/test/mocks/MockProxy.sol: permissionless, local chains only (DeployLocal refuses a live chain). */
export const mockProxyAbi = parseAbi([
  "function setRound(uint80 roundId, int256 answer, uint256 updatedAt)",
  "function setRoundFull(uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt)",
  "function push(int256 answer, uint256 updatedAt) returns (uint80 roundId)",
  "function setRevertAll(bool v)",
  "function setRevertOnMissing(bool v)",
  "function setAccessController(address c)",
  "function addPhase() returns (address aggregator)",
  "function phaseId() view returns (uint16)",
  "function description() view returns (string)",
  "function accessController() view returns (address)",
  "function aggregator() view returns (address)",
]);
