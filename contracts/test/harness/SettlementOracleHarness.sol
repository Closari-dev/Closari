// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {SettlementOracle} from "../../src/SettlementOracle.sol";
import {IMarketFactory} from "../../src/interfaces/IMarketFactory.sol";

/// @notice Test and fork access to the oracle's close-round check, guards and tie band. Never deployed.
contract SettlementOracleHarness is SettlementOracle {
    constructor() SettlementOracle(address(1), address(1), address(1)) {}

    function closeRound(address feed, uint80 roundId, uint64 closeTs)
        external
        view
        returns (int256 answer, uint256 updatedAt, uint80 latest)
    {
        return _closeRound(feed, roundId, closeTs);
    }

    function guards(address token, IMarketFactory.DayInfo calldata d, int256 answer, uint256 updatedAt)
        external
        view
        returns (uint8)
    {
        return uint8(_guards(token, d, answer, updatedAt));
    }

    function tie(int256 s, int256 edge, uint16 bandBps) external pure returns (bool) {
        return _tie(s, edge, bandBps);
    }
}
