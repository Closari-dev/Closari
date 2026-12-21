// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Constants} from "../src/lib/Constants.sol";
import {Test} from "forge-std/Test.sol";

/// @notice The shared settlement constants (Chainlink settlement spec C8, C12): one definition each.
contract ConstantsTest is Test {
    function test_chainlinkSettlementConstants() public pure {
        assertEq(Constants.CL_STALE_MAX, 87_300, "24 h heartbeat plus 15 minutes");
        assertEq(Constants.MIN_TIE_BAND_BPS, 25);
        assertEq(Constants.MAX_TIE_BAND_BPS, 200);
    }
}
