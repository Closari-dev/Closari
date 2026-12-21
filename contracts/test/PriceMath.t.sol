// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {PriceMath} from "../src/lib/PriceMath.sol";
import {Test} from "forge-std/Test.sol";
import {SafeCastLib} from "solady/utils/SafeCastLib.sol";

contract PriceMathHarness {
    function rescale(int256 price8, uint256 multiplierNow, uint256 multiplierThen) external pure returns (int256) {
        return PriceMath.rescale(price8, multiplierNow, multiplierThen);
    }
}

contract PriceMathTest is Test {
    PriceMathHarness h = new PriceMathHarness();

    function test_rescale_dividendStepAfterClose() public pure {
        assertEq(PriceMath.rescale(18_812_000_000, 1.01e18, 1e18), 19_000_120_000);
        assertEq(PriceMath.rescale(18_812_000_000, 1e18, 1e18), 18_812_000_000);
    }

    function test_rescale_revertsOnOversizedMultiplier() public {
        vm.expectRevert(SafeCastLib.Overflow.selector);
        h.rescale(18_812_000_000, uint256(type(int256).max) + 1, 1e18);
        vm.expectRevert(SafeCastLib.Overflow.selector);
        h.rescale(18_812_000_000, 1e18, uint256(type(int256).max) + 1);
    }

    function test_rescale_revertsOnZeroMultiplierThen() public {
        vm.expectRevert(PriceMath.ZeroMultiplier.selector);
        h.rescale(18_812_000_000, 1e18, 0);
    }
}
