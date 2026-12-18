// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {HousePool} from "../src/HousePool.sol";
import {IHousePool} from "../src/interfaces/IHousePool.sol";
import {StubPoolMarket} from "./mocks/StubPoolMarket.sol";
import {PoolUnitFixture} from "./utils/PoolUnitFixture.sol";
import {ERC20} from "solady/tokens/ERC20.sol";

contract HousePoolQueueTest is PoolUnitFixture {
    uint64 internal constant HALT = T0 + 1 days;

    function setUp() public override {
        super.setUp();
        vm.warp(T0 + 1); // a request in the deploy block would already count as matured
    }

    /// @dev One short trading cycle with no result: a traded market is swept for its budget, which opens a new window
    ///      strictly after every request made before this call.
    function _cycle() internal {
        vm.warp(block.timestamp + 1);
        StubPoolMarket m = _stub(HALT);
        _allocate(m, 1e6);
        _mark(m, 0, 0);
        vm.warp(block.timestamp + 1);
        _sweep(m, 1e6);
    }

    function test_request_movesSharesIntoThePool() public {
        _deposit(lp1, 10_000e6);
        vm.expectEmit(true, true, false, true, address(hp));
        emit IHousePool.WithdrawQueued(0, lp1, 4_000e6);
        vm.prank(lp1);
        uint256 id = hp.requestWithdraw(4_000e6, lp2);
        assertEq(id, 0);
        assertEq(hp.queueTail(), 1);
        assertEq(hp.balanceOf(address(hp)), 4_000e6);
        assertEq(hp.queuedShares(), 4_000e6);
        (address owner, uint64 at, address receiver, uint256 shares) = hp.requests(0);
        assertEq(owner, lp1);
        assertEq(at, T0 + 1);
        assertEq(receiver, lp2);
        assertEq(shares, 4_000e6);
        assertEq(hp.queuedAssetsEstimate(), 4_000e6);
        _checkLedger();
    }

    function test_request_checks() public {
        _deposit(lp1, 10_000e6);
        vm.prank(lp1);
        vm.expectRevert(IHousePool.ZeroAmount.selector);
        hp.requestWithdraw(0, lp1);
        vm.prank(lp1);
        vm.expectRevert(HousePool.ZeroAddress.selector);
        hp.requestWithdraw(1, address(0));
        vm.prank(lp2);
        vm.expectRevert(ERC20.InsufficientBalance.selector);
        hp.requestWithdraw(1, lp2);
    }

    function test_process_refusedWhileTrading() public {
        _deposit(lp1, 100_000e6);
        StubPoolMarket m = _stub(HALT);
        _allocate(m, 750e6);
        _mark(m, -1e6, 1e6);
        _request(lp1, 1_000e6);
        vm.expectRevert(IHousePool.MarketsTrading.selector);
        hp.processQueue(1);
        vm.warp(block.timestamp + 1); // the window must open after the request
        _sweep(m, 750e6);
        uint256 paid = _process(1);
        assertGt(paid, 0);
        assertEq(hp.queueHead(), 1);
    }

    function test_process_exactPricingInTheWindow() public {
        _deposit(lp1, 100_000e6);
        StubPoolMarket m = _stub(HALT);
        _allocate(m, 750e6);
        uint256 s2 = _deposit(lp2, 20_000e6);
        _request(lp2, s2);
        _mark(m, -100e6, 300e6);
        vm.warp(block.timestamp + 1); // the window must open after the request
        _sweep(m, 900e6); // the market made 150 for the pool while lp2 waited
        assertEq(hp.navInstant(), hp.navDeposit(), "one price when nothing trades");
        uint256 want = s2 * hp.navInstant() / hp.totalSupply();
        uint256 b0 = usdg.balanceOf(lp2);
        vm.expectEmit(true, false, false, true, address(hp));
        emit IHousePool.WithdrawProcessed(0, want);
        hp.processQueue(10);
        gWithdrawn += want;
        _checkLedger();
        assertEq(usdg.balanceOf(lp2) - b0, want, "no exit fee on the queue");
        assertGt(want, 20_000e6, "the queued LP shares the result made while waiting");
        assertEq(hp.queuedShares(), 0);
        assertEq(hp.balanceOf(address(hp)), 0);
    }

    function test_process_partialWhenFreeCashRunsOut() public {
        _deposit(lp1, 50_000e6);
        _deposit(lp2, 50_000e6);
        vm.prank(timelock);
        hp.setLimits(200, 5_000, 25);
        for (uint256 i; i < 20; ++i) {
            _allocate(_stub(HALT), 2_000e6); // 40,000 reserved, untraded; 60,000 free
        }
        StubPoolMarket t = _stub(HALT); // one traded market, swept later to open the window
        _allocate(t, 1e6);
        _mark(t, 0, 0);
        _request(lp1, 49_000e6);
        _request(lp2, 30_000e6);
        vm.warp(block.timestamp + 1);
        _sweep(t, 1e6); // the window opens after both requests
        uint256 paid = _process(10);
        assertEq(paid, 49_000e6);
        assertEq(hp.queueHead(), 1, "the second request waits: 30,000 > 11,000 free");
        assertEq(hp.queuedShares(), 30_000e6);
        assertEq(hp.freeCash(), 11_000e6);
        assertEq(_process(10), 0, "still waiting");
        // the queue estimate (30,000) is above freeCash (11,000): nothing is left for instant exits
        vm.prank(lp2);
        vm.expectRevert(IHousePool.InsufficientFreeCash.selector);
        hp.withdrawInstant(1_000e6, lp2, 0);
        assertEq(_process(0), 0);
    }

    function test_allocate_queueFirst() public {
        _deposit(lp1, 100_000e6);
        _request(lp1, 99_500e6);
        address m = makeAddr("m");
        vm.prank(factory);
        vm.expectRevert(IHousePool.QueueFirst.selector);
        hp.allocate(m, 750e6); // 100,000 free < 750 + 99,500 queued
    }

    function test_maturedQueuePending_timing() public {
        _deposit(lp1, 100_000e6);
        StubPoolMarket m = _stub(HALT);
        _allocate(m, 750e6);
        _request(lp1, 1_000e6);
        assertFalse(hp.maturedQueuePending(), "requested after the last window opened");
        _mark(m, -1e6, 1e6);
        vm.warp(HALT + 1 hours);
        _sweep(m, 750e6); // the window opens now
        assertTrue(hp.maturedQueuePending(), "older than the window: listing must wait");
        vm.warp(block.timestamp + 1);
        _request(lp1, 1_000e6); // inside the window
        _process(1);
        assertEq(hp.queueHead(), 1, "only the request older than the window was paid");
        assertFalse(hp.maturedQueuePending(), "a request made inside the window does not block listing");
        assertEq(_process(1), 0, "and it waits for the next window");
        _cycle();
        assertTrue(hp.maturedQueuePending());
        _process(1);
        assertEq(hp.queueHead(), 2);
        assertFalse(hp.maturedQueuePending());
    }

    function test_jitFeeCapture_blocked() public {
        _deposit(lp1, 100_000e6);
        uint256 sh = _deposit(lp2, 10_000e6); // the attacker, in an open window
        _request(lp2, sh);
        _addFees(1_000e6); // the router distributes fees
        assertEq(_process(10), 0, "not paid: the request is not older than the window");
        assertEq(hp.queueHead(), 0);
        assertEq(hp.balanceOf(address(hp)), sh, "shares still escrowed");
        assertEq(usdg.balanceOf(lp2), 0);
        _cycle(); // one more trading cycle opens a new window
        uint256 want = sh * hp.navInstant() / hp.totalSupply();
        assertEq(_process(10), want, "paid at the then-current exact price");
        assertEq(usdg.balanceOf(lp2), want);
        assertEq(hp.queueHead(), 1);
    }

    function test_sameBlockRequest_notMatured() public {
        _deposit(lp1, 100_000e6);
        StubPoolMarket m = _stub(HALT);
        _allocate(m, 750e6);
        _mark(m, -1e6, 1e6);
        vm.warp(HALT + 1 hours);
        _sweep(m, 750e6); // the window opens now
        _request(lp1, 1_000e6); // same block
        assertFalse(hp.maturedQueuePending());
        assertEq(_process(10), 0);
        assertEq(hp.queueHead(), 0);
        _cycle();
        assertTrue(hp.maturedQueuePending());
        assertGt(_process(10), 0);
        assertEq(hp.queueHead(), 1);
    }

    function test_process_frozenReceiver_deferredNotBlocking() public {
        _deposit(lp1, 50_000e6);
        _deposit(lp2, 50_000e6);
        vm.prank(lp1);
        hp.requestWithdraw(10_000e6, lp3);
        _request(lp2, 10_000e6);
        usdg.setFrozen(lp3, true);
        _cycle();
        vm.expectEmit(true, false, false, true, address(hp));
        emit IHousePool.WithdrawDeferred(lp3, 10_000e6);
        hp.processQueue(10);
        gWithdrawn += 20_000e6;
        _checkLedger();
        assertEq(hp.owedWithdrawal(lp3), 10_000e6);
        assertEq(usdg.balanceOf(lp2), 10_000e6, "the next request was still paid");
        assertEq(hp.queueHead(), 2);
        hp.claimWithdrawal(lp3); // still frozen: stays owed, no revert
        assertEq(hp.owedWithdrawal(lp3), 10_000e6);
        usdg.setFrozen(lp3, false);
        vm.expectEmit(true, false, false, true, address(hp));
        emit IHousePool.WithdrawClaimed(lp3, 10_000e6);
        vm.prank(lp1);
        hp.claimWithdrawal(lp3); // anyone may push it
        assertEq(usdg.balanceOf(lp3), 10_000e6);
        assertEq(hp.owedWithdrawal(lp3), 0);
        assertEq(hp.owedTotal(), 0);
        _checkLedger();
    }

    /// A receiver contract that cannot call the pool is still paid: anyone pushes its deferred payout.
    function test_claimWithdrawal_pushedToAReceiverThatCannotCall() public {
        address vault = address(new NoCalls());
        _track(vault);
        _deposit(lp1, 50_000e6);
        vm.prank(lp1);
        hp.requestWithdraw(10_000e6, vault);
        usdg.setFrozen(vault, true);
        _cycle();
        hp.processQueue(10);
        gWithdrawn += 10_000e6;
        _checkLedger();
        assertEq(hp.owedWithdrawal(vault), 10_000e6);
        usdg.setFrozen(vault, false);
        vm.prank(lp2);
        hp.claimWithdrawal(vault);
        assertEq(usdg.balanceOf(vault), 10_000e6);
        assertEq(hp.owedTotal(), 0);
        _checkLedger();
    }

    /// Shares sent straight to the pool are not a request: they stay in the supply, nobody can redeem them, and the
    /// queue pays only the shares it recorded.
    function test_sharesSentToThePool_areLockedForGood() public {
        _deposit(lp1, 50_000e6);
        _deposit(lp2, 50_000e6);
        _request(lp2, 10_000e6);
        vm.prank(lp1);
        hp.transfer(address(hp), 5_000e6);
        _checkLedger();
        assertEq(hp.balanceOf(address(hp)), hp.queuedShares() + 5_000e6);
        uint256 pps = _pps();
        _cycle();
        assertEq(_process(10), 10_000e6);
        assertEq(hp.queueHead(), 1);
        assertEq(hp.queuedShares(), 0);
        assertEq(hp.balanceOf(address(hp)), 5_000e6, "the sent shares stay in the pool");
        assertEq(_pps(), pps, "other LPs neither gain nor lose");
    }

    function test_claimWithdrawal_nothingOwed_returns() public {
        vm.recordLogs();
        hp.claimWithdrawal(lp1);
        assertEq(vm.getRecordedLogs().length, 0);
    }

    function test_claimWithdrawal_refusedAgain_staysOwed() public {
        _deposit(lp1, 50_000e6);
        _request(lp1, 10_000e6);
        usdg.setFrozen(lp1, true);
        _cycle();
        _process(10);
        usdg.setPaused(true);
        vm.expectEmit(true, false, false, true, address(hp));
        emit IHousePool.WithdrawDeferred(lp1, 10_000e6);
        hp.claimWithdrawal(lp1);
        assertEq(hp.owedWithdrawal(lp1), 10_000e6);
        assertEq(hp.owedTotal(), 10_000e6);
        _checkLedger();
    }

    /// Many LPs exit instantly through a trading day: exits stop at free cash minus the queue, the 0.25% fee stays, and
    /// the remaining LPs' value per share (worst-case marks) never falls.
    function test_bankRun_exitsStopAtFreeCashMinusQueue() public {
        address[10] memory lps;
        for (uint256 i; i < 10; ++i) {
            lps[i] = makeAddr(string.concat("runner", vm.toString(i)));
            _deposit(lps[i], 10_000e6);
        }
        vm.prank(timelock);
        hp.setLimits(200, 5_000, 25);
        StubPoolMarket[] memory ms = new StubPoolMarket[](20);
        for (uint256 i; i < 20; ++i) {
            ms[i] = _stub(HALT);
            _allocate(ms[i], 2_000e6); // 40,000 reserved, 60,000 free
        }
        for (uint256 i; i < 20; ++i) {
            _mark(ms[i], -1_000e6, 500e6); // worst-case marks: −20,000
        }
        assertEq(hp.navInstant(), 80_000e6);
        _request(lps[0], hp.balanceOf(lps[0])); // the queue ranks ahead of instant exits
        uint256 exited;
        for (uint256 i = 1; i < 10; ++i) {
            uint256 sh = hp.balanceOf(lps[i]);
            uint256 gross = sh * hp.navInstant() / hp.totalSupply();
            uint256 fee = (gross * 25 + 9_999) / 10_000;
            uint256 q = hp.queuedAssetsEstimate();
            uint256 avail = hp.freeCash() > q ? hp.freeCash() - q : 0;
            if (gross - fee > avail) {
                vm.prank(lps[i]);
                vm.expectRevert(IHousePool.InsufficientFreeCash.selector);
                hp.withdrawInstant(sh, lps[i], 0);
                break;
            }
            uint256 pps = _pps();
            uint256 free0 = hp.freeCash();
            uint256 out = _withdraw(lps[i], sh);
            assertEq(out, gross - fee);
            assertEq(free0 - hp.freeCash(), out, "the exit fee stays");
            assertGe(_pps(), pps, "value per share never falls below the worst-case marks");
            ++exited;
        }
        assertEq(exited, 6);
        assertGe(hp.freeCash(), hp.queuedAssetsEstimate(), "the queued LP can still be paid in full");
    }

    /// Boundary of the QueueFirst refusal: free cash exactly equal to budget + queued estimate is accepted.
    function test_allocate_queueFirst_boundary() public {
        _deposit(lp1, 100_000e6);
        _request(lp1, 99_250e6); // estimate 99,250; free cash 100,000
        address m = makeAddr("m");
        vm.prank(factory);
        hp.allocate(m, 750e6); // 100,000 == 750 + 99,250
        assertEq(hp.freeCash(), 99_250e6);
        address m2 = makeAddr("m2");
        vm.prank(factory);
        vm.expectRevert(IHousePool.QueueFirst.selector);
        hp.allocate(m2, 1);
    }

    /// Instant exits get exactly freeCash minus the queue estimate; one unit more is refused.
    function test_instantExit_cappedAtFreeCashMinusQueue() public {
        _deposit(lp1, 100_000e6);
        vm.prank(timelock);
        hp.setLimits(200, 5_000, 0); // no exit fee, so shares map one to one to assets here
        for (uint256 i; i < 20; ++i) {
            _allocate(_stub(HALT), 2_000e6); // 40,000 reserved untraded: 60,000 free, navInstant 100,000
        }
        _request(lp1, 10_000e6); // queue estimate 10,000: 50,000 left for instant exits
        vm.prank(lp1);
        vm.expectRevert(IHousePool.InsufficientFreeCash.selector);
        hp.withdrawInstant(50_000e6 + 1, lp1, 0);
        assertEq(_withdraw(lp1, 50_000e6), 50_000e6);
        assertEq(hp.freeCash(), hp.queuedAssetsEstimate(), "exactly the queue's share is left");
    }

    function test_queue_maturesAfter24h_withoutTrading() public {
        _deposit(lp1, 100_000e6);
        _request(lp1, 1_000e6);
        uint256 at = block.timestamp;
        vm.warp(at + 24 hours - 1);
        assertFalse(hp.maturedQueuePending());
        assertEq(_process(10), 0);
        assertEq(hp.queueHead(), 0);
        vm.warp(at + 24 hours);
        assertTrue(hp.maturedQueuePending());
        uint256 want = 1_000e6 * hp.navInstant() / hp.totalSupply();
        assertEq(_process(10), want);
        assertEq(usdg.balanceOf(lp1), want);
        assertFalse(hp.maturedQueuePending());
    }

    function test_massQueue_doesNotJam() public {
        uint256 sh = _deposit(lp1, 100_000e6);
        _request(lp1, sh); // nearly all shares (the dead shares stay)
        uint256 at = block.timestamp;
        address m = makeAddr("m");
        vm.prank(factory);
        vm.expectRevert(IHousePool.QueueFirst.selector);
        hp.allocate(m, 1e6); // the jam condition: no market can be funded
        assertEq(_process(10), 0, "no later traded sweep can come, and 24 hours have not passed");
        vm.warp(at + 24 hours);
        assertTrue(hp.maturedQueuePending());
        uint256 want = sh * hp.navInstant() / hp.totalSupply();
        assertEq(_process(10), want);
        assertEq(hp.queueHead(), 1);
    }
}

/// @dev A receiver with no functions: it can hold USDG but can never call the pool.
contract NoCalls {}
