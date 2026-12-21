// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {ISettlementOracle} from "../../src/interfaces/ISettlementOracle.sol";

contract MockSettlementOracle {
    mapping(address => mapping(uint32 => ISettlementOracle.CloseResult)) internal _close;

    function setCloseResult(address token, uint32 dayId, ISettlementOracle.CloseResult calldata r) external {
        _close[token][dayId] = r;
    }

    function closeResult(address token, uint32 dayId) external view returns (ISettlementOracle.CloseResult memory) {
        return _close[token][dayId];
    }
}
