// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {HousePool} from "../src/HousePool.sol";
import {LMSRMarket} from "../src/LMSRMarket.sol";
import {IHousePool} from "../src/interfaces/IHousePool.sol";
import {ILMSRMarket} from "../src/interfaces/ILMSRMarket.sol";
import {PoolFixture} from "./utils/PoolFixture.sol";

/// @notice Fees reach the pool before deposits reopen. The pool refuses to sweep a resolved market whose fees are
///         still in its escrow, so the one-transaction capture (sweep every traded market, deposit, distribute, exit)
///         reverts, and a deposit made once the window opens is priced with every fee already in free cash: it
///         captures nothing through an instant exit or through the queue.
contract PoolFeeCaptureTest is PoolFixture {
    address internal attacker = makeAddr("attacker");
    int64 internal constant TIE_S = 19_100_000_000; // on the +150 bps strike: market 3 and the range void TIE_ZONE

    function setUp() public override {
        super.setUp();
        usdg.mint(seeder, SEED); // the depositor pays (M9 H3), the shares go to the attacker: as many as the seed
        vm.prank(seeder);
        usdg.approve(address(hp), type(uint256).max);
    }

    /// @dev Lists FRI, trades both sides of every market, closes on the +150 bps strike (markets 3 and 6 void), settles.
    function _tradeDay() internal returns (address[] memory mk) {
        mk = _listAndFund();
        for (uint256 i; i < mk.length; ++i) {
            vm.prank(alice);
            LMSRMarket(mk[i]).buy(1, _scaled(40), type(uint256).max, type(uint64).max, address(0));
            vm.prank(bob);
            LMSRMarket(mk[i]).buy(0, _scaled(40), type(uint256).max, type(uint64).max, address(0));
        }
        assertEq(hp.tradedLiveMarkets(), mk.length);
        _closeAndSettleFri(TIE_S);
        uint256 resolvedWithFees;
        for (uint256 i; i < mk.length; ++i) {
            LMSRMarket m = LMSRMarket(mk[i]);
            if (m.state() == ILMSRMarket.State.Resolved && m.feeEscrow() != 0) ++resolvedWithFees;
        }
        assertGt(resolvedWithFees, 0, "resolved markets hold fees");
    }

    function _sweepAll(address[] memory mk) internal {
        for (uint256 i; i < mk.length; ++i) {
            LMSRMarket(mk[i]).sweep();
        }
    }

    function _distributeAll(address[] memory mk) internal {
        for (uint256 i; i < mk.length; ++i) {
            if (LMSRMarket(mk[i]).state() == ILMSRMarket.State.Resolved) fr.distribute(mk[i]);
        }
    }

    /// @dev One transaction: sweep every final market (ending the freeze), deposit, distribute, exit at once.
    function bundleInstant(address[] memory mk) external returns (int256 profit) {
        _sweepAll(mk);
        vm.prank(seeder);
        uint256 sh = hp.deposit(SEED, attacker, 0);
        _distributeAll(mk);
        vm.prank(attacker);
        uint256 out = hp.withdrawInstant(sh, attacker, 0);
        profit = int256(out) - int256(SEED);
    }

    /// @dev One transaction: sweep every final market, deposit, queue the exit, distribute.
    function bundleQueue(address[] memory mk) external {
        _sweepAll(mk);
        vm.prank(seeder);
        uint256 sh = hp.deposit(SEED, attacker, 0);
        vm.prank(attacker);
        hp.requestWithdraw(sh, attacker);
        _distributeAll(mk);
    }

    function test_bundle_instantExit_refusedFeesFirst() public {
        vm.prank(timelock);
        hp.setLimits(MAX_BUDGET_BPS, 4_000, 0); // the worst case: no exit fee at all
        address[] memory mk = _tradeDay();
        vm.expectRevert(HousePool.FeesFirst.selector);
        this.bundleInstant(mk);
    }

    function test_bundle_queue_refusedFeesFirst() public {
        address[] memory mk = _tradeDay();
        vm.expectRevert(HousePool.FeesFirst.selector);
        this.bundleQueue(mk);
    }

    /// A voided market keeps its fees for the refunds and sweeps without a distribution; a resolved one waits.
    function test_onSweep_voidedSweepsWithFees_resolvedWaitsForDistribute() public {
        address[] memory mk = _tradeDay();
        LMSRMarket ud = LMSRMarket(mk[3]);
        assertEq(uint8(ud.state()), uint8(ILMSRMarket.State.Voided), "the close sits on its strike: voided");
        assertGt(ud.feeEscrow(), 0);
        ud.sweep();
        (,,, bool live,) = hp.marketInfo(address(ud));
        assertFalse(live);

        LMSRMarket r = LMSRMarket(mk[0]);
        assertEq(uint8(r.state()), uint8(ILMSRMarket.State.Resolved));
        assertGt(r.feeEscrow(), 0);
        vm.expectRevert(HousePool.FeesFirst.selector);
        r.sweep();
        (,,, live,) = hp.marketInfo(address(r));
        assertTrue(live, "the refused sweep changed nothing");
        fr.distribute(address(r));
        r.sweep();
        (,,, live,) = hp.marketInfo(address(r));
        assertFalse(live);
    }

    /// @dev Distribute, then sweep: deposits stay frozen until the last traded sweep, and by then every resolved
    ///      market's fees are in free cash.
    function _distributeThenSweep(address[] memory mk) internal {
        _distributeAll(mk);
        for (uint256 i; i + 1 < mk.length; ++i) {
            LMSRMarket(mk[i]).sweep();
        }
        vm.prank(seeder);
        vm.expectRevert(IHousePool.DepositsFrozen.selector);
        hp.deposit(SEED, attacker, 0); // one traded market is still live
        LMSRMarket(mk[mk.length - 1]).sweep();
        assertEq(hp.tradedLiveMarkets(), 0, "the window is open");
        for (uint256 i; i < mk.length; ++i) {
            LMSRMarket m = LMSRMarket(mk[i]);
            if (m.state() == ILMSRMarket.State.Resolved) assertEq(m.feeEscrow(), 0, "every fee reached the pool");
        }
        assertEq(hp.navDeposit(), hp.navInstant(), "one price in the window");
    }

    function _instantExitProfit(uint16 exitFeeBps) internal returns (int256 profit) {
        vm.prank(timelock);
        hp.setLimits(MAX_BUDGET_BPS, 4_000, exitFeeBps);
        address[] memory mk = _tradeDay();
        _distributeThenSweep(mk);
        vm.prank(seeder);
        uint256 sh = hp.deposit(SEED, attacker, 0);
        vm.prank(attacker);
        uint256 out = hp.withdrawInstant(sh, attacker, 0);
        profit = int256(out) - int256(SEED);
        emit log_named_int("instant exit: attacker profit net of the exit fee (base units)", profit);
        assertLe(profit, 0, "a deposit made in the window captures no fee");
    }

    function test_distributeThenSweep_instantExit_noExitFee_capturesNothing() public {
        _instantExitProfit(0);
    }

    function test_distributeThenSweep_instantExit_defaultExitFee_capturesNothing() public {
        assertLt(_instantExitProfit(25), 0, "the exit fee is a pure cost");
    }

    function test_distributeThenSweep_queue_capturesNoFeeShare() public {
        address[] memory mk = _tradeDay();
        uint256 seederValue0 = hp.balanceOf(seeder) * hp.navInstant() / hp.totalSupply();
        _distributeThenSweep(mk);
        assertGt(hp.balanceOf(seeder) * hp.navInstant() / hp.totalSupply(), seederValue0, "the fees went to the LPs");
        vm.prank(seeder);
        uint256 sh = hp.deposit(SEED, attacker, 0);
        vm.prank(attacker);
        hp.requestWithdraw(sh, attacker);
        vm.warp(block.timestamp + hp.QUEUE_MATURITY());
        hp.processQueue(10);
        assertEq(hp.queueHead(), 1, "the attacker's request was paid");
        uint256 out = usdg.balanceOf(attacker);
        emit log_named_int("queue: attacker fee share (base units)", int256(out) - int256(SEED));
        assertLe(out, SEED, "no fee share");
        assertLe(SEED - out, 1, "only the rounding in the pool's favour");
    }
}

/// @notice The same with markets of 4 USDG and a pool of 100.
contract PoolFeeCaptureSmallTest is PoolFeeCaptureTest {
    constructor() {
        (BUDGET, SEED, MAX_BUDGET_BPS) = (4e6, 100e6, 500);
    }
}
