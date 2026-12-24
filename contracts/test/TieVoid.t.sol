// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {LMSRMarket} from "../src/LMSRMarket.sol";
import {ILMSRMarket} from "../src/interfaces/ILMSRMarket.sol";
import {ISettlementOracle} from "../src/interfaces/ISettlementOracle.sol";
import {PoolFixture} from "./utils/PoolFixture.sol";

/// @notice What a tie pays (settlement spec C43), with the real pool, router, markets and oracle and the launch fees.
///         bob holds YES, alice holds NO. In the hour before the open alice holds the price of NO at 98% and sells the
///         push back in the last second. The averages paid her for that (finding M-1 of the review of 2026-12-24).
contract TieVoidTest is PoolFixture {
    struct Result {
        int256 alice;
        int256 bob;
        int256 pool;
        uint256 pushFees;
        uint256 pushTrades;
    }

    constructor() {
        (BUDGET, SEED, MAX_BUDGET_BPS) = (140e6, 5_000e6, 500);
    }

    function setUp() public override {
        super.setUp();
        vm.startPrank(timelock);
        factory.setTemplate(new int16[](1), new int16[](0)); // one strike at the price: 188.00
        factory.setFees(25, 250);
        vm.stopPrank();
    }

    function _usdg(address a) internal view returns (int256) {
        return int256(usdg.balanceOf(a));
    }

    function _poolValue() internal view returns (int256) {
        return int256(hp.freeCash() + hp.reserved());
    }

    function _buy(LMSRMarket m, address who, uint8 k, uint256 sh) internal {
        vm.prank(who);
        m.buy(k, sh, type(uint256).max, type(uint64).max, address(0));
    }

    /// @dev Buys outcome k in steps until its price reaches `target`; answers the shares and the trades.
    function _pushTo(LMSRMarket m, address who, uint8 k, uint256 target) internal returns (uint256 sh, uint256 trades) {
        uint256 step = m.config().bWad / 1e12 / 20;
        while (m.prices()[k] < target) {
            _buy(m, who, k, step);
            sh += step;
            ++trades;
        }
    }

    /// @dev One day with `held` shares on each side. `push`: 0 none, 1 sold back before the open, 2 kept.
    function _day(uint256 push, int256 close8, uint256 held) internal returns (Result memory r) {
        uint256 snap = vm.snapshotState();
        vm.warp(FRI_OPEN - 3 hours);
        LMSRMarket m = LMSRMarket(_fund(_listAt(FRI, NVDA_PRICE))[0]);
        (r.alice, r.bob, r.pool) = (-_usdg(alice), -_usdg(bob), -_poolValue());
        for (uint256 i; i < 20; ++i) {
            _buy(m, bob, 1, held / 20);
            _buy(m, alice, 0, held / 20);
        }
        if (push != 0) {
            vm.warp(FRI_OPEN - 1 hours);
            uint256 fees = m.feesPaid(alice);
            uint256 sh;
            (sh, r.pushTrades) = _pushTo(m, alice, 0, 98e16);
            vm.warp(FRI_OPEN - 1);
            if (push == 1) {
                vm.prank(alice);
                m.sell(0, sh, 0, type(uint64).max, address(0));
                ++r.pushTrades;
            }
            r.pushFees = m.feesPaid(alice) - fees;
        }
        _closeAndSettleFri(int64(close8));
        m.claim(alice);
        m.claim(bob);
        if (m.state() == ILMSRMarket.State.Resolved) fr.distribute(address(m));
        m.sweep();
        assertLe(usdg.balanceOf(address(m)), 3, "nothing but rounding stays");
        if (close8 == NVDA_PRICE) {
            (, uint8 reason, uint256[] memory v) = m.finalInfo();
            assertEq(reason, uint8(ISettlementOracle.VoidReason.TIE_ZONE));
            assertEq(v[0], m.config().priorWad[0]);
            assertEq(v[1], m.config().priorWad[1]);
        }
        (r.alice, r.bob, r.pool) = (r.alice + _usdg(alice), r.bob + _usdg(bob), r.pool + _poolValue());
        vm.revertToState(snap);
    }

    function _show(string memory name, Result memory r) internal {
        emit log_named_int(string.concat(name, ": alice, base units"), r.alice);
        emit log_named_int("    bob", r.bob);
        emit log_named_int("    pool", r.pool);
    }

    /// The finding. The averages paid alice 9.81 USDG for ten shares and bob 0.20. Now the push moves nobody's payout.
    /// On a tie the fees come back, so it costs her the rounding of her trades; without a tie it costs the fees as well.
    function test_push_earnsNothingOnATie() public {
        Result memory quiet = _day(0, NVDA_PRICE, 10e6);
        Result memory pushed = _day(1, NVDA_PRICE, 10e6);
        _show("tie, nobody pushes", quiet);
        _show("tie, alice pushes and sells back", pushed);
        assertEq(pushed.bob, quiet.bob, "bob is paid the same to the unit");
        assertLt(pushed.alice, quiet.alice, "the push earns nothing");
        assertLe(uint256(quiet.alice - pushed.alice), 2 * pushed.pushTrades + 1, "its cost on a tie: rounding");
        assertGe(pushed.pool, quiet.pool);
        assertGe(quiet.pool, 0, "the pool has its whole budget back");

        int256 down = NVDA_PRICE * 98 / 100;
        quiet = _day(0, down, 10e6);
        pushed = _day(1, down, 10e6);
        assertEq(pushed.bob, quiet.bob);
        assertGe(quiet.alice - pushed.alice, int256(pushed.pushFees), "without a tie the push costs its fees");
        emit log_named_int("the push without a tie costs, base units", quiet.alice - pushed.alice);
    }

    /// Kept to the end, the push is paid at the opening price too: a large loss, and the pool's gain.
    function test_push_keptToTheOpen_losesMore() public {
        Result memory quiet = _day(0, NVDA_PRICE, 10e6);
        Result memory kept = _day(2, NVDA_PRICE, 10e6);
        _show("tie, alice pushes and keeps", kept);
        assertEq(kept.bob, quiet.bob);
        assertLt(kept.alice, quiet.alice - int256(uint256(BUDGET)));
        assertGt(kept.pool, quiet.pool);
    }

    /// The positions of the others do not make a push pay either.
    function test_push_againstLargePositions() public {
        Result memory quiet = _day(0, NVDA_PRICE, 30e6);
        Result memory pushed = _day(1, NVDA_PRICE, 30e6);
        assertEq(pushed.bob, quiet.bob);
        assertLt(pushed.alice, quiet.alice);
        assertGe(pushed.pool, 0);
    }

    /// What stays (known issue): the rarer voids of the oracle pay the average, so there the push still pays.
    function test_push_stillPaysOnAPause() public {
        Result memory quiet = _pauseDay(0);
        Result memory pushed = _pauseDay(1);
        _show("pause, nobody pushes", quiet);
        _show("pause, alice pushes and sells back", pushed);
        assertGt(pushed.alice, quiet.alice);
        assertLt(pushed.bob, quiet.bob);
    }

    function _pauseDay(uint256 push) internal returns (Result memory r) {
        vm.warp(FRI_OPEN - 3 hours);
        uint256 snap = vm.snapshotState();
        LMSRMarket m = LMSRMarket(_fund(_listAt(FRI, NVDA_PRICE))[0]);
        (r.alice, r.bob) = (-_usdg(alice), -_usdg(bob));
        for (uint256 i; i < 20; ++i) {
            _buy(m, bob, 1, 5e5);
            _buy(m, alice, 0, 5e5);
        }
        if (push != 0) {
            vm.warp(FRI_OPEN - 1 hours);
            (uint256 sh,) = _pushTo(m, alice, 0, 98e16);
            vm.warp(FRI_OPEN - 1);
            vm.prank(alice);
            m.sell(0, sh, 0, type(uint64).max, address(0));
        }
        vm.warp(FRI_OPEN);
        nvda.setOraclePaused(true);
        _closeAndSettleFri(NVDA_PRICE);
        (, uint8 reason,) = m.finalInfo();
        assertEq(reason, uint8(ISettlementOracle.VoidReason.ORACLE_PAUSED));
        m.claim(alice);
        m.claim(bob);
        (r.alice, r.bob) = (r.alice + _usdg(alice), r.bob + _usdg(bob));
        vm.revertToState(snap);
    }

    /// A RANGE market, which the launch does not have. A tie on the upper edge pays the lowest bucket, which clearly
    /// lost, its opening price as well. Who buys it for cents just before the open gains; bob is paid the same, and the
    /// pool keeps its budget. A template with a RANGE market needs a decision about this first (spec §8.2).
    function test_range_tiePaysTheBucketThatLost_neverFromTheBudget() public {
        int16[] memory edges = new int16[](2);
        (edges[0], edges[1]) = (-150, 150);
        vm.prank(timelock);
        factory.setTemplate(new int16[](0), edges);
        int256[2] memory bobGets;
        for (uint256 i; i < 2; ++i) {
            uint256 snap = vm.snapshotState();
            vm.warp(FRI_OPEN - 3 hours);
            LMSRMarket m = LMSRMarket(_fund(_listAt(FRI, NVDA_PRICE))[0]);
            uint256 b = m.config().bWad / 1e12;
            _buy(m, bob, 1, 2 * b); // the stock has moved to the upper edge: the two upper buckets are dear
            _buy(m, bob, 2, 2 * b);
            assertLt(m.prices()[0], 7e16, "the lowest bucket costs cents");
            vm.warp(FRI_OPEN - 1);
            int256 gain = -_usdg(alice);
            if (i == 1) _buy(m, alice, 0, b / 10);
            _closeAndSettleFri(m.config().edges[1]);
            (, uint8 reason,) = m.finalInfo();
            assertEq(reason, uint8(ISettlementOracle.VoidReason.TIE_ZONE));
            m.claim(alice);
            gain += _usdg(alice);
            if (i == 1) assertGt(gain, 0, "KNOWN: the late buyer gains");
            bobGets[i] = int256(m.claim(bob));
            m.sweep();
            assertGe(hp.freeCash(), SEED, "the pool has its whole budget back");
            vm.revertToState(snap);
        }
        assertEq(bobGets[0], bobGets[1], "and nobody else pays for it");
    }
}

/// @notice The same with the launch's 3 USDG a market and a pool of 100.
contract TieVoidSmallTest is TieVoidTest {
    constructor() {
        (BUDGET, SEED, MAX_BUDGET_BPS) = (3e6, 100e6, 500);
    }
}
