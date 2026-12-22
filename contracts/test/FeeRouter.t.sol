// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {FeeRouter} from "../src/FeeRouter.sol";
import {HousePool} from "../src/HousePool.sol";
import {IFeeRouter} from "../src/interfaces/IFeeRouter.sol";
import {ILMSRMarket} from "../src/interfaces/ILMSRMarket.sol";
import {MockUSDG} from "./mocks/MockUSDG.sol";
import {StubFactory} from "./mocks/StubFactory.sol";
import {StubFeeMarket} from "./mocks/StubFeeMarket.sol";
import {Test} from "forge-std/Test.sol";

contract FeeRouterTest is Test {
    MockUSDG internal usdg;
    StubFactory internal fac;
    HousePool internal hp;
    FeeRouter internal fr;
    address internal oracle = makeAddr("oracle");
    address internal timelock = makeAddr("timelock");
    address internal treasury = makeAddr("treasury");
    address internal treasury2 = makeAddr("treasury2");
    address internal keeper = makeAddr("keeper");
    address internal keeper2 = makeAddr("keeper2");
    address internal b1 = makeAddr("builder1");
    address internal b2 = makeAddr("builder2");

    function setUp() public {
        vm.warp(1_795_000_000);
        usdg = new MockUSDG();
        fac = new StubFactory();
        address predictedRouter = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        hp = new HousePool(address(usdg), predictedRouter, address(fac), timelock, address(this));
        fr = new FeeRouter(address(usdg), address(hp), address(fac), oracle, timelock, treasury);
        assertEq(address(fr), predictedRouter, "router address prediction");
    }

    function _market() internal returns (StubFeeMarket m) {
        m = new StubFeeMarket(usdg, address(fr));
        fac.set(address(m), true);
    }

    function _one(address m) internal pure returns (address[] memory a) {
        a = new address[](1);
        a[0] = m;
    }

    function _fund(uint256 amount) internal {
        usdg.mint(address(this), amount);
        usdg.approve(address(fr), amount);
        fr.fundBounty(amount);
    }

    function _checkRouterSolvency() internal view {
        assertGe(
            usdg.balanceOf(address(fr)),
            fr.treasuryOwed() + fr.bountyFund() + fr.builderReserve(),
            "router holds every amount it owes"
        );
        assertLe(fr.bountyOwedTotal(), fr.bountyFund());
    }

    function test_constructorRejectsZero() public {
        vm.expectRevert(IFeeRouter.ZeroAddress.selector);
        new FeeRouter(address(0), address(hp), address(fac), oracle, timelock, treasury);
        vm.expectRevert(IFeeRouter.ZeroAddress.selector);
        new FeeRouter(address(usdg), address(0), address(fac), oracle, timelock, treasury);
        vm.expectRevert(IFeeRouter.ZeroAddress.selector);
        new FeeRouter(address(usdg), address(hp), address(0), oracle, timelock, treasury);
        vm.expectRevert(IFeeRouter.ZeroAddress.selector);
        new FeeRouter(address(usdg), address(hp), address(fac), address(0), timelock, treasury);
        vm.expectRevert(IFeeRouter.ZeroAddress.selector);
        new FeeRouter(address(usdg), address(hp), address(fac), oracle, address(0), treasury);
        vm.expectRevert(IFeeRouter.ZeroAddress.selector);
        new FeeRouter(address(usdg), address(hp), address(fac), oracle, timelock, address(0));
    }

    function test_distribute_exactSplit() public {
        StubFeeMarket m = _market();
        m.book(b1, 1_000e6);
        m.book(b2, 600e6);
        m.book(address(0), 400e6); // 2,000 in fees, 1,600 attributed to builders
        vm.expectEmit(true, false, false, true, address(fr));
        emit IFeeRouter.Distributed(address(m), 2_000e6, 1_620e6, 200e6, 100e6, 80e6, 20e6);
        fr.distribute(address(m));
        assertEq(hp.freeCash(), 1_620e6);
        assertEq(usdg.balanceOf(address(hp)), 1_620e6);
        assertEq(fr.treasuryOwed(), 200e6);
        assertEq(fr.bountyFund(), 100e6);
        assertEq(fr.bountyBalance(), 100e6);
        assertEq(fr.builderPot(address(m)), 80e6);
        assertEq(fr.builderReserve(), 80e6);
        assertTrue(fr.distributed(address(m)));
        assertEq(usdg.balanceOf(address(fr)), 380e6);
        fr.distribute(address(m)); // the second pull returns 0: nothing changes
        assertEq(fr.builderPot(address(m)), 80e6);
        assertEq(hp.freeCash(), 1_620e6);
        _checkRouterSolvency();
    }

    /// I10: toPool + toTreasury + toBounty + builderPot == amount, and builder claims stay within the pot.
    function testFuzz_split_I10(uint256 fees, uint256 f1, uint256 f2) public {
        fees = bound(fees, 1, 1e15);
        f1 = bound(f1, 0, fees);
        f2 = bound(f2, 0, fees - f1);
        StubFeeMarket m = _market();
        if (f1 != 0) m.book(b1, f1);
        if (f2 != 0) m.book(b2, f2);
        if (fees - f1 - f2 != 0) m.book(address(0), fees - f1 - f2);
        uint256 free0 = hp.freeCash();
        fr.distribute(address(m));
        uint256 toPool = hp.freeCash() - free0;
        uint256 toT = fr.treasuryOwed();
        uint256 toB = fr.bountyFund();
        uint256 pot = fr.builderPot(address(m));
        assertEq(toPool + toT + toB + pot, fees, "I10: nothing created or lost");
        assertEq(toT, fees * 1_000 / 10_000);
        assertEq(toB, fees * 500 / 10_000);
        assertEq(pot, (f1 + f2) * 500 / 10_000);
        assertGe(toPool, fees * 8_000 / 10_000, "the pool gets at least 80%");
        fr.claimBuilder(b1, _one(address(m)));
        fr.claimBuilder(b2, _one(address(m)));
        assertEq(usdg.balanceOf(b1), f1 * 500 / 10_000);
        assertEq(usdg.balanceOf(b2), f2 * 500 / 10_000);
        assertLe(usdg.balanceOf(b1) + usdg.balanceOf(b2), pot, "I10: builder claims within the pot");
        assertEq(fr.builderPaid(address(m)), usdg.balanceOf(b1) + usdg.balanceOf(b2));
        _checkRouterSolvency();
    }

    function test_distribute_unknownMarket_noFees_notResolved() public {
        StubFeeMarket m = new StubFeeMarket(usdg, address(fr)); // not registered with the factory
        vm.expectRevert(IFeeRouter.UnknownMarket.selector);
        fr.distribute(address(m));
        fac.set(address(m), true);
        fr.distribute(address(m)); // no fees: returns, not marked
        assertFalse(fr.distributed(address(m)));
        m.setResolved(false);
        m.book(b1, 10e6);
        vm.expectRevert(ILMSRMarket.NotResolved.selector);
        fr.distribute(address(m)); // a voided market refunds its fees to traders instead
    }

    function test_builderlessShare_goesToThePool() public {
        StubFeeMarket m = _market();
        m.book(address(0), 1_000e6);
        fr.distribute(address(m));
        assertEq(hp.freeCash(), 850e6, "80% plus the builderless 5%");
        assertEq(fr.builderPot(address(m)), 0);
    }

    function test_claimBuilder_oncePerMarket_skipsUndistributed() public {
        StubFeeMarket m1 = _market();
        StubFeeMarket m2 = _market();
        StubFeeMarket m3 = _market();
        m1.book(b1, 1_000e6);
        m2.book(b1, 2_000e6);
        m3.book(b1, 500e6);
        fr.distribute(address(m1));
        fr.distribute(address(m2)); // m3 not distributed yet
        address[] memory list = new address[](4);
        (list[0], list[1], list[2], list[3]) = (address(m1), address(m2), address(m3), address(m1)); // m1 twice
        vm.expectEmit(true, false, false, true, address(fr));
        emit IFeeRouter.BuilderClaimed(b1, 150e6);
        fr.claimBuilder(b1, list);
        assertEq(usdg.balanceOf(b1), 150e6);
        fr.claimBuilder(b1, list); // nothing left: no transfer, no revert
        assertEq(usdg.balanceOf(b1), 150e6);
        fr.distribute(address(m3));
        fr.claimBuilder(b1, list);
        assertEq(usdg.balanceOf(b1), 175e6);
        assertEq(fr.builderReserve(), 0);
        _checkRouterSolvency();
    }

    function test_claimBuilder_frozenBuilder_leavesEveryMarketUnclaimed() public {
        StubFeeMarket m1 = _market();
        StubFeeMarket m0 = _market();
        StubFeeMarket m2 = _market();
        m1.book(b1, 1_000e6);
        m0.book(b2, 100e6); // b1 has nothing here
        m2.book(b1, 2_000e6);
        fr.distribute(address(m1));
        fr.distribute(address(m0));
        fr.distribute(address(m2));
        address[] memory list = new address[](3);
        (list[0], list[1], list[2]) = (address(m1), address(m0), address(m2));
        usdg.setFrozen(b1, true);
        vm.expectEmit(true, false, false, true, address(fr));
        emit IFeeRouter.PayoutDeferred(b1, 150e6);
        fr.claimBuilder(b1, list);
        assertFalse(fr.builderClaimed(b1, address(m1)));
        assertFalse(fr.builderClaimed(b1, address(m2)));
        assertEq(fr.builderPaid(address(m1)), 0);
        assertEq(fr.builderPaid(address(m2)), 0);
        assertEq(fr.builderReserve(), 50e6 + 5e6 + 100e6);
        usdg.setFrozen(b1, false);
        fr.claimBuilder(b1, list);
        assertEq(usdg.balanceOf(b1), 150e6);
        _checkRouterSolvency();
    }

    function test_creditBounty_sourcesOnly() public {
        vm.expectRevert(IFeeRouter.NotSettlementSource.selector);
        fr.creditBounty(keeper, 1);
    }

    function test_creditBounty_emptyFund_creditsZero_neverReverts() public {
        vm.expectEmit(true, false, false, true, address(fr));
        emit IFeeRouter.BountyCredited(keeper, 5e6, 0);
        vm.prank(oracle);
        fr.creditBounty(keeper, 5e6);
        vm.prank(address(fac));
        fr.creditBounty(keeper, type(uint256).max);
        assertEq(fr.bountyOwed(keeper), 0);
        assertEq(fr.bountyOwedTotal(), 0);
    }

    function test_creditBounty_capsAtTheUncommittedFund() public {
        _fund(3e6);
        vm.prank(oracle);
        fr.creditBounty(keeper, 2e6);
        vm.expectEmit(true, false, false, true, address(fr));
        emit IFeeRouter.BountyCredited(keeper2, 5e6, 1e6);
        vm.prank(address(fac));
        fr.creditBounty(keeper2, 5e6);
        assertEq(fr.bountyOwed(keeper), 2e6);
        assertEq(fr.bountyOwed(keeper2), 1e6);
        assertEq(fr.bountyBalance(), 0);
        vm.prank(oracle);
        fr.creditBounty(keeper, 1e6); // nothing left: dropped
        _fund(10e6);
        assertEq(fr.bountyOwed(keeper), 2e6, "a shortfall is never owed later");
        assertEq(fr.bountyBalance(), 10e6);
    }

    function testFuzz_creditBounty_neverReverts(uint256 fund, uint256 req, bool fromOracle) public {
        fund = bound(fund, 0, 1e15);
        if (fund != 0) _fund(fund);
        uint256 avail = fr.bountyBalance();
        vm.prank(fromOracle ? oracle : address(fac));
        fr.creditBounty(keeper, req);
        assertEq(fr.bountyOwed(keeper), req < avail ? req : avail);
        assertLe(fr.bountyOwedTotal(), fr.bountyFund());
    }

    function test_fundBounty_emits() public {
        usdg.mint(address(this), 7e6);
        usdg.approve(address(fr), 7e6);
        vm.expectEmit(true, false, false, true, address(fr));
        emit IFeeRouter.BountyFunded(address(this), 7e6);
        fr.fundBounty(7e6);
        assertEq(fr.bountyFund(), 7e6);
    }

    function test_claimBounty_paysAndDefers() public {
        _fund(10e6);
        vm.prank(oracle);
        fr.creditBounty(keeper, 4e6);
        usdg.setFrozen(keeper, true);
        vm.expectEmit(true, false, false, true, address(fr));
        emit IFeeRouter.PayoutDeferred(keeper, 4e6);
        fr.claimBounty(keeper);
        assertEq(fr.bountyOwed(keeper), 4e6);
        assertEq(fr.bountyFund(), 10e6);
        usdg.setFrozen(keeper, false);
        fr.claimBounty(keeper);
        assertEq(usdg.balanceOf(keeper), 4e6);
        assertEq(fr.bountyOwed(keeper), 0);
        assertEq(fr.bountyOwedTotal(), 0);
        assertEq(fr.bountyFund(), 6e6);
        fr.claimBounty(keeper); // nothing owed: a no-op
        _checkRouterSolvency();
    }

    function test_treasury_claimDeferAndRotate() public {
        StubFeeMarket m = _market();
        m.book(address(0), 1_000e6);
        fr.distribute(address(m)); // 100 owed to the treasury
        usdg.setFrozen(treasury, true);
        vm.expectEmit(true, false, false, true, address(fr));
        emit IFeeRouter.PayoutDeferred(treasury, 100e6);
        fr.claimTreasury();
        assertEq(fr.treasuryOwed(), 100e6);
        vm.expectRevert(IFeeRouter.NotTimelock.selector);
        fr.setTreasury(treasury2);
        vm.prank(timelock);
        vm.expectRevert(IFeeRouter.ZeroAddress.selector);
        fr.setTreasury(address(0));
        vm.expectEmit(false, false, false, true, address(fr));
        emit IFeeRouter.TreasurySet(treasury2);
        vm.prank(timelock);
        fr.setTreasury(treasury2);
        vm.expectEmit(true, false, false, true, address(fr));
        emit IFeeRouter.TreasuryClaimed(treasury2, 100e6);
        fr.claimTreasury();
        assertEq(usdg.balanceOf(treasury2), 100e6);
        assertEq(fr.treasuryOwed(), 0);
        fr.claimTreasury(); // nothing owed: a no-op
        _checkRouterSolvency();
    }
}
