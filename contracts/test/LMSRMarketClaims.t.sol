// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {LMSRMarket} from "../src/LMSRMarket.sol";
import {ILMSRMarket} from "../src/interfaces/ILMSRMarket.sol";
import {IMarketFactory} from "../src/interfaces/IMarketFactory.sol";
import {MockMalformedTransferToken} from "./mocks/MockMalformedTransferToken.sol";
import {MockUSDG} from "./mocks/MockUSDG.sol";
import {MarketFixture} from "./utils/MarketFixture.sol";
import {SafeTransferLib} from "solady/utils/SafeTransferLib.sol";

contract LMSRMarketClaimsTest is MarketFixture {
    uint8 internal constant TIE = 3;
    LMSRMarket internal m;

    function setUp() public override {
        super.setUp();
        m = _market(IMarketFactory.Kind.ABOVE, _uniform(2), BUDGET);
        _buy(m, alice, 1, _scaled(100));
        _buy(m, bob, 0, _scaled(50));
        _buy(m, carol, 1, _scaled(30));
    }

    function _resolveYes() internal {
        vm.warp(CLOSE);
        vm.prank(oracle);
        m.resolve(1, 18_900_000_000);
    }

    function _void() internal {
        vm.warp(HALT);
        vm.prank(oracle);
        m.voidMarket(TIE);
    }

    function _addrs(address a, address b) internal pure returns (address[] memory x) {
        x = new address[](2);
        (x[0], x[1]) = (a, b);
    }

    function test_claim_beforeFinal_reverts() public {
        vm.expectRevert(ILMSRMarket.NotFinal.selector);
        m.claim(alice);
        assertEq(m.claimable(alice), 0);
    }

    function test_claim_resolved() public {
        _resolveYes();
        assertEq(m.claimable(alice), _scaled(100));
        uint256 before = usdg.balanceOf(alice);
        vm.expectEmit(true, false, false, true, address(m));
        emit ILMSRMarket.Claimed(alice, _scaled(100));
        vm.prank(bob); // anyone may call; alice is paid
        assertEq(m.claim(alice), _scaled(100));
        assertEq(usdg.balanceOf(alice) - before, _scaled(100));
        assertEq(m.claim(alice), 0); // once
        assertEq(m.claim(bob), 0); // nothing owed, no event
        assertEq(m.claimable(alice), 0);
        assertEq(m.paidOut(), _scaled(100));
    }

    function test_claim_voided_refundsFees() public {
        uint256 fees = m.feesPaid(alice);
        assertGt(fees, 0);
        _void();
        (,, uint256[] memory v) = m.finalInfo();
        uint256 expected = _scaled(100) * v[1] / 1e18 + fees;
        uint256 escrow = m.feeEscrow();
        assertEq(m.claimable(alice), expected);
        assertEq(m.claim(alice), expected);
        assertEq(m.feeEscrow(), escrow - fees);
        assertEq(m.paidOut(), expected - fees);
    }

    function test_claimMany_frozenDeferred_othersPaid() public {
        _resolveYes();
        usdg.setFrozen(alice, true);
        vm.expectEmit(true, false, false, true, address(m));
        emit ILMSRMarket.ClaimDeferred(alice, _scaled(100));
        m.claimMany(_addrs(alice, carol));
        assertEq(m.claimable(alice), _scaled(100)); // still owed
        assertEq(m.claimable(carol), 0);
        assertEq(m.paidOut(), _scaled(30));
        usdg.setFrozen(alice, false);
        assertEq(m.claim(alice), _scaled(100));
    }

    /// @dev A token whose `transfer` returns malformed data must defer the claim, never revert it.
    function _malformedTransfer(uint256 mode) internal {
        vm.etch(address(usdg), address(new MockMalformedTransferToken()).code);
        vm.store(address(usdg), bytes32(0), bytes32(mode));
    }

    function test_claim_malformedReturn_deferredNotReverted() public {
        _resolveYes();
        uint256[3] memory modes = [uint256(1), 2, 3]; // 1 byte, the word 2, the word 0
        for (uint256 i; i < modes.length; ++i) {
            _malformedTransfer(modes[i]);
            vm.expectEmit(true, false, false, true, address(m));
            emit ILMSRMarket.ClaimDeferred(alice, _scaled(100));
            assertEq(m.claim(alice), 0);
            assertEq(m.claimable(alice), _scaled(100)); // still owed
            assertEq(m.paidOut(), 0);
        }
    }

    function test_claimMany_malformedReturn_doesNotRevertBatch() public {
        _resolveYes();
        _malformedTransfer(2);
        vm.expectEmit(true, false, false, true, address(m));
        emit ILMSRMarket.ClaimDeferred(alice, _scaled(100));
        m.claimMany(_addrs(alice, carol)); // must not revert
        assertEq(m.claimable(alice), _scaled(100));
        assertEq(m.claimable(carol), _scaled(30));
        // a healthy token pays everyone afterwards: restore the mode to "returns nothing" (accepted)
        vm.store(address(usdg), bytes32(0), bytes32(uint256(0)));
        m.claimMany(_addrs(alice, carol));
        assertEq(m.claimable(alice), 0);
        assertEq(m.claimable(carol), 0);
        assertEq(m.paidOut(), _scaled(130));
    }

    function test_claim_pausedToken_deferred_stateUnchanged() public {
        _void();
        uint256 escrow = m.feeEscrow();
        uint256 owed = m.claimable(bob);
        usdg.setPaused(true);
        assertEq(m.claim(bob), 0);
        assertEq(m.feeEscrow(), escrow);
        assertEq(m.paidOut(), 0);
        assertEq(m.claimable(bob), owed);
        usdg.setPaused(false);
        assertEq(m.claim(bob), owed);
    }

    function test_sweep_resolved() public {
        vm.expectRevert(ILMSRMarket.NotFinal.selector);
        m.sweep();
        _resolveYes();
        uint256 cash = m.cash();
        m.sweep();
        (uint256 budget, uint256 returned, uint256 lastWorst, uint256 lastBest) = pool.swept(address(m));
        assertEq(budget, BUDGET);
        assertEq(returned, cash - _scaled(130)); // winning (YES) shares: 100 + 30
        assertEq(lastWorst, cash - _scaled(130)); // max trader liability is YES
        assertEq(lastBest, cash - _scaled(50)); // min is NO
        assertEq(usdg.balanceOf(address(pool)), returned);
        vm.expectRevert(ILMSRMarket.AlreadySwept.selector);
        m.sweep();
        assertEq(m.claim(alice), _scaled(100)); // claims still succeed after the sweep
        assertEq(m.claim(carol), _scaled(30));
    }

    function test_sweep_voided_thenEveryClaimSucceeds() public {
        _void();
        uint256 reserve = m.liability();
        uint256 cash = m.cash();
        m.sweep();
        (, uint256 returned,,) = pool.swept(address(m));
        assertEq(returned, cash - reserve);
        m.claim(alice);
        m.claim(bob);
        m.claim(carol);
        assertEq(m.feeEscrow(), 0);
        assertLe(m.paidOut(), reserve);
        assertEq(usdg.balanceOf(address(m)), reserve - m.paidOut()); // only rounding dust is left
    }

    function test_sweep_pausedToken_revertsThenSucceeds() public {
        _resolveYes();
        usdg.setPaused(true);
        vm.expectRevert(SafeTransferLib.TransferFailed.selector);
        m.sweep();
        assertEq(pool.sweepCalls(), 0);
        usdg.setPaused(false);
        m.sweep();
        assertEq(pool.sweepCalls(), 1);
    }

    function test_pullFees() public {
        uint256 escrow = m.feeEscrow();
        vm.expectRevert(ILMSRMarket.NotRouter.selector);
        m.pullFees();
        vm.prank(router);
        vm.expectRevert(ILMSRMarket.NotResolved.selector);
        m.pullFees();
        _resolveYes();
        vm.prank(router);
        assertEq(m.pullFees(), escrow);
        assertEq(usdg.balanceOf(router), escrow);
        assertEq(m.feeEscrow(), 0);
        vm.prank(router);
        assertEq(m.pullFees(), 0);
        uint256 expectedReturn = m.cash() - _scaled(130);
        vm.expectEmit(false, false, false, true, address(m));
        emit ILMSRMarket.Swept(expectedReturn, escrow);
        m.sweep();
    }

    function test_pullFees_voided_reverts() public {
        _void();
        vm.prank(router);
        vm.expectRevert(ILMSRMarket.NotResolved.selector);
        m.pullFees();
    }
}

/// @notice The same with markets of 4 USDG.
contract LMSRMarketClaimsSmallTest is LMSRMarketClaimsTest {
    constructor() {
        BUDGET = 4e6;
    }
}
