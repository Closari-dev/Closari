// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {LMSRMarket} from "../src/LMSRMarket.sol";
import {IMarketFactory} from "../src/interfaces/IMarketFactory.sol";
import {PoolFixture} from "./utils/PoolFixture.sol";

/// @notice The M3 day with the real pool and router: seed, list, trade, open, close, settle, claim, sweep, distribute,
///         builder and treasury claims, bounty claims, process the queue, list the next day. I6 holds throughout.
contract PoolE2ETest is PoolFixture {
    address internal builderA = makeAddr("builderA");
    address internal lp2 = makeAddr("lp2");

    uint256 internal deposited;
    uint256 internal withdrawn;
    int256 internal pnl;
    uint256 internal toPoolTotal;

    function _ledger() internal view {
        assertEq(
            int256(hp.freeCash() + hp.reserved()),
            int256(deposited) - int256(withdrawn) + pnl + int256(toPoolTotal),
            "I6"
        );
        assertGe(usdg.balanceOf(address(hp)), hp.freeCash() + hp.owedTotal(), "pool solvency");
        assertGe(
            usdg.balanceOf(address(fr)), fr.treasuryOwed() + fr.bountyFund() + fr.builderReserve(), "router solvency"
        );
    }

    function test_day_withRealPoolAndRouter() public {
        deposited = SEED;
        usdg.mint(address(this), 100e6);
        usdg.approve(address(fr), 100e6);
        fr.fundBounty(100e6);

        // A second LP joins before the day and queues its exit.
        usdg.mint(lp2, 10_000e6);
        vm.prank(lp2);
        usdg.approve(address(hp), 10_000e6);
        vm.warp(FRI_OPEN - 3 hours);
        vm.prank(lp2);
        uint256 s2 = hp.deposit(10_000e6, lp2, 0);
        deposited += 10_000e6;
        assertEq(s2, 10_000e6);
        vm.prank(lp2);
        hp.requestWithdraw(s2, lp2);

        address[] memory mk = _listAndFund();
        assertEq(fr.bountyOwed(lister), 1e6, "listing bounty credited from the fund");
        _ledger();

        LMSRMarket above = LMSRMarket(mk[3]); // +100 bps strike
        vm.prank(alice);
        above.buy(1, 50e6, type(uint256).max, type(uint64).max, builderA);
        vm.prank(bob);
        above.buy(0, 20e6, type(uint256).max, type(uint64).max, address(0));
        _openFri();
        LMSRMarket ud = LMSRMarket(mk[7]);
        vm.prank(alice);
        ud.buy(1, 10e6, type(uint256).max, type(uint64).max, builderA);
        assertEq(hp.tradedLiveMarkets(), 2);
        _ledger();

        int64 s = above.config().edges[0] + 100_000_000; // $1 above the strike, clear of every tie zone
        _closeAndSettleFri(s);
        assertEq(above.claim(alice), 50e6);
        assertEq(above.claim(bob), 0);
        assertEq(ud.claim(alice), 10e6);

        for (uint256 i; i < mk.length; ++i) {
            uint256 ret = _returnedOf(mk[i]);
            LMSRMarket(mk[i]).sweep();
            pnl += int256(ret) - int256(uint256(BUDGET));
            (,,, bool live,) = hp.marketInfo(mk[i]);
            assertFalse(live);
        }
        assertEq(hp.reserved(), 0);
        assertEq(hp.sumWorst(), 0);
        assertEq(hp.sumBest(), 0);
        assertEq(hp.tradedLiveMarkets(), 0);
        _ledger();

        uint256 tOwed;
        for (uint256 i; i < mk.length; ++i) {
            LMSRMarket m = LMSRMarket(mk[i]);
            uint256 amount = m.feeEscrow();
            uint256 pot = m.builderFeesTotal() * 500 / 10_000;
            fr.distribute(mk[i]);
            assertEq(m.feeEscrow(), 0);
            if (amount == 0) continue;
            toPoolTotal += amount - amount * 1_000 / 10_000 - amount * 500 / 10_000 - pot;
            tOwed += amount * 1_000 / 10_000;
        }
        assertEq(fr.treasuryOwed(), tOwed);
        _ledger();

        uint256 wantB = above.feesByBuilder(builderA) * 500 / 10_000 + ud.feesByBuilder(builderA) * 500 / 10_000;
        assertGt(wantB, 0);
        fr.claimBuilder(builderA, mk);
        assertEq(usdg.balanceOf(builderA), wantB);
        fr.claimTreasury();
        assertEq(usdg.balanceOf(treasury), tOwed);
        assertEq(fr.bountyOwed(keeper), 2e6 + 5e5, "close and open bounties");
        fr.claimBounty(keeper);
        assertEq(usdg.balanceOf(keeper), 2e6 + 5e5);
        _ledger();

        assertTrue(hp.maturedQueuePending(), "lp2 asked before the window opened");
        vm.prank(lister);
        vm.expectRevert(IMarketFactory.QueuePending.selector);
        factory.listDay(address(nvda), MON, new bytes[](0));
        uint256 want = s2 * hp.navInstant() / hp.totalSupply();
        hp.processQueue(10);
        withdrawn += want;
        assertEq(usdg.balanceOf(lp2), want);
        _ledger();

        vm.prank(lister);
        address[] memory mon = factory.listDay(address(nvda), MON, new bytes[](0));
        assertEq(mon.length, 8);
        for (uint256 i; i < mon.length; ++i) {
            assertEq(usdg.balanceOf(mon[i]), BUDGET);
        }
        assertEq(factory.dayInfo(address(nvda), MON).refPrice8, s);
        _ledger();
    }
}
