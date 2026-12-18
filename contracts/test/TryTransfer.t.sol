// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {TryTransferHarness} from "./harness/TryTransferHarness.sol";
import {MockMalformedTransferToken} from "./mocks/MockMalformedTransferToken.sol";
import {MockUSDG} from "./mocks/MockUSDG.sol";
import {Test} from "forge-std/Test.sol";

contract TryTransferTest is Test {
    TryTransferHarness internal h;
    MockUSDG internal usdg;
    address internal to = makeAddr("to");

    function setUp() public {
        h = new TryTransferHarness();
        usdg = new MockUSDG();
        usdg.mint(address(h), 100);
    }

    function test_success() public {
        assertTrue(h.tryTransfer(address(usdg), to, 10));
        assertEq(usdg.balanceOf(to), 10);
    }

    function test_refusedTransfer_returnsFalse() public {
        usdg.setFrozen(to, true);
        assertFalse(h.tryTransfer(address(usdg), to, 10));
        usdg.setFrozen(to, false);
        usdg.setPaused(true);
        assertFalse(h.tryTransfer(address(usdg), to, 10));
        assertEq(usdg.balanceOf(address(h)), 100);
    }

    function test_noCode_returnsFalse() public {
        assertFalse(h.tryTransfer(makeAddr("eoa"), to, 10));
    }

    /// Mode (slot 0): 0 = empty return (accepted, the token has code), 1 = one byte, 2 = a word of 2, 3 = a word of 0.
    function test_returnData() public {
        address t = address(new MockMalformedTransferToken());
        assertTrue(h.tryTransfer(t, to, 1), "empty return");
        vm.store(t, bytes32(0), bytes32(uint256(1)));
        assertFalse(h.tryTransfer(t, to, 1), "one byte");
        vm.store(t, bytes32(0), bytes32(uint256(2)));
        assertFalse(h.tryTransfer(t, to, 1), "a word that is not 1");
        vm.store(t, bytes32(0), bytes32(uint256(3)));
        assertFalse(h.tryTransfer(t, to, 1), "false");
    }
}
