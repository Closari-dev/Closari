// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {TryTransfer} from "../../src/lib/TryTransfer.sol";

/// @notice Exposes the internal library for its unit tests. Never deployed.
contract TryTransferHarness {
    function tryTransfer(address token, address to, uint256 amount) external returns (bool) {
        return TryTransfer.tryTransfer(token, to, amount);
    }
}
