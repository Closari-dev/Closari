// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {MockUSDG} from "./mocks/MockUSDG.sol";
import {Test} from "forge-std/Test.sol";

/// @notice Devnet tooling only (M5a spec D52): the real USDG's EIP-3009 facet can be removed, after which both
///         EIP-3009 calls revert FacetNotFound() and Closari falls back to Permit2.
contract MockUSDGFacetTest is Test {
    MockUSDG internal usdg;

    function setUp() public {
        usdg = new MockUSDG();
    }

    function test_facetNotFound_selector() public pure {
        assertEq(MockUSDG.FacetNotFound.selector, bytes4(0x800ab12c));
    }

    function test_facetRemoved_bothEip3009CallsRevert() public {
        assertFalse(usdg.authorizationState(address(1), bytes32(0)));
        usdg.setFacetRemoved(true);
        vm.expectRevert(MockUSDG.FacetNotFound.selector);
        usdg.authorizationState(address(1), bytes32(0));
        vm.expectRevert(MockUSDG.FacetNotFound.selector);
        usdg.receiveWithAuthorization(address(1), address(this), 1, 0, 1, bytes32(0), 27, bytes32(0), bytes32(0));
        usdg.setFacetRemoved(false);
        assertFalse(usdg.authorizationState(address(1), bytes32(0)));
    }
}
