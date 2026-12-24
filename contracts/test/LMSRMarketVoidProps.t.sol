// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {LMSRMarket} from "../src/LMSRMarket.sol";
import {ILMSRMarket} from "../src/interfaces/ILMSRMarket.sol";
import {IMarketFactory} from "../src/interfaces/IMarketFactory.sol";
import {MarketSettlement} from "../src/lib/MarketSettlement.sol";
import {MarketFixture} from "./utils/MarketFixture.sol";

/// @notice Backend §3.6 void tests, by name. Fees are on (base 50 bps) and refunded on a void.
contract LMSRMarketVoidPropsTest is MarketFixture {
    uint8 internal constant TIE_ZONE = 3;
    uint8 internal constant CORP_ACTION = 4;
    uint8 internal constant ORACLE_PAUSED = 5; // pays the averages of the hour before the halt, like 6, 8 and 10
    uint8 internal constant GUARDIAN = 9;
    uint256 internal constant FUNDS = 10_000_000e6;
    /// @dev The budgets of the corporate-action fuzz test. A prior of 2% needs 3.92 USDG for b = 1 share.
    uint96 internal lowBudget = 600e6;
    uint96 internal highBudget = 20_000e6;

    function _actors(LMSRMarket m, uint256 k, string memory tag) internal returns (address[] memory a) {
        a = new address[](k);
        for (uint256 i; i < k; ++i) {
            a[i] = makeAddr(string.concat(tag, vm.toString(i)));
            usdg.mint(a[i], FUNDS);
            vm.prank(a[i]);
            usdg.approve(address(m), type(uint256).max);
        }
    }

    function _balances(address[] memory a) internal view returns (uint256 s) {
        for (uint256 i; i < a.length; ++i) {
            s += usdg.balanceOf(a[i]);
        }
    }

    function _claimAll(LMSRMarket m, address[] memory a) internal returns (uint256 paid) {
        for (uint256 i; i < a.length; ++i) {
            paid += m.claim(a[i]);
        }
    }

    function _voidAtHalt(LMSRMarket m) internal {
        vm.warp(HALT);
        vm.prank(oracle);
        m.voidMarket(ORACLE_PAUSED);
    }

    /// @dev The brief's 4-cycle attack: A buys Δ YES, B buys Δ YES, A sells Δ YES, E buys Δ NO (Δ = b).
    function _washCycle(LMSRMarket m, address[] memory w, uint256 d) internal returns (int256[3] memory net) {
        net[0] += int256(_buy(m, w[0], 1, d));
        net[1] += int256(_buy(m, w[1], 1, d));
        net[0] -= int256(_sell(m, w[0], 1, d));
        net[2] += int256(_buy(m, w[2], 0, d));
    }

    function test_void_washCycle_noDrain() public {
        LMSRMarket m = _market(IMarketFactory.Kind.ABOVE, _uniform(2), BUDGET / 2);
        address[] memory w = _actors(m, 3, "wash");
        uint256 d = m.config().bWad / 1e12;
        uint256 start = _balances(w);
        for (uint256 c; c < 4; ++c) {
            _washCycle(m, w, d);
        }
        assertEq(m.shares(w[1], 1), 4 * d);
        assertEq(m.shares(w[2], 0), 4 * d);
        _voidAtHalt(m);
        assertLe(m.liability(), m.cash(), "L_void <= cash");
        _claimAll(m, w);
        assertLe(_balances(w), start, "the attackers profit from a void");
        m.sweep();
        (, uint256 returned,,) = pool.swept(address(m));
        assertGe(returned, BUDGET / 2, "the pool loses on a balanced void");
    }

    function test_void_netPaidRule_isDrainable() public {
        // Reference implementation of the REJECTED rule (refund each account's net USDG paid), test folder only.
        LMSRMarket m = _market(IMarketFactory.Kind.ABOVE, _uniform(2), BUDGET / 2);
        address[] memory w = _actors(m, 3, "netpaid");
        uint256 d = m.config().bWad / 1e12;
        int256[3] memory net;
        for (uint256 c; c < 4; ++c) {
            int256[3] memory n1 = _washCycle(m, w, d);
            for (uint256 i; i < 3; ++i) {
                net[i] += n1[i];
            }
        }
        uint256 refunds;
        for (uint256 i; i < 3; ++i) {
            if (net[i] > 0) refunds += uint256(net[i]);
        }
        assertGt(refunds, m.cash() + m.feeEscrow(), "the net-paid rule must owe more than the market holds");
    }

    function _randomTrades(LMSRMarket m, address[] memory a, uint256 seed, uint256 count)
        internal
        returns (uint256[2] memory tally)
    {
        return _randomTrades(m, a, seed, count, address(0));
    }

    /// @dev Answers the trades tried and done. One trade in two names builder `bd`. Orders go from one base unit to
    ///      b / 5, whatever the market's size.
    function _randomTrades(LMSRMarket m, address[] memory a, uint256 seed, uint256 count, address bd)
        internal
        returns (uint256[2] memory tally)
    {
        uint8 n = m.config().n;
        uint256 most = m.config().bWad / 5e12;
        for (uint256 k; k < count; ++k) {
            uint256 r = uint256(keccak256(abi.encode(seed, k)));
            uint256 t = block.timestamp + (r % 600);
            vm.warp(t < HALT ? t : HALT - 1);
            address who = a[(r >> 8) % a.length];
            uint8 o = uint8((r >> 16) % n);
            uint256 sh = 1 + (r >> 24) % most;
            address by = (r >> 72) % 2 == 0 ? bd : address(0);
            if ((r >> 64) % 3 != 0) {
                ++tally[0];
                vm.prank(who);
                try m.buy(o, sh, type(uint256).max, type(uint64).max, by) {
                    ++tally[1];
                } catch {}
            } else {
                uint256 held = m.shares(who, o);
                if (held == 0) continue;
                ++tally[0];
                vm.prank(who);
                try m.sell(o, 1 + sh % held, 0, type(uint64).max, by) {
                    ++tally[1];
                } catch {}
            }
        }
    }

    /// forge-config: default.fuzz.runs = 200
    /// forge-config: release.fuzz.runs = 100000
    function testFuzz_void_bounded(uint256 seed) public {
        LMSRMarket m = _market(IMarketFactory.Kind.RANGE, _uniform(4), BUDGET);
        address[] memory a = _actors(m, 16, "fz");
        _randomTrades(m, a, seed, 1 + seed % 200);
        _voidAtHalt(m);
        assertLe(m.liability(), m.cash(), "L_void <= cash");
        uint256 bal = usdg.balanceOf(address(m));
        uint256 paid = _claimAll(m, a);
        assertLe(paid, bal);
        assertEq(m.feeEscrow(), 0, "every fee refunded");
        assertLe(m.paidOut(), m.liability());
        m.sweep();
    }

    /// forge-config: default.fuzz.runs = 200
    /// forge-config: release.fuzz.runs = 100000
    function testFuzz_void_bounded_arbitrarySimplex(uint256 seed, uint256[3] memory vr) public {
        LMSRMarket m = _market(IMarketFactory.Kind.RANGE, _uniform(4), BUDGET);
        address[] memory a = _actors(m, 16, "sx");
        _randomTrades(m, a, seed, 1 + seed % 200);
        uint256[] memory v = new uint256[](4);
        v[0] = bound(vr[0], 0, 1e18);
        v[1] = bound(vr[1], 0, 1e18 - v[0]);
        v[2] = bound(vr[2], 0, 1e18 - v[0] - v[1]);
        v[3] = 1e18 - v[0] - v[1] - v[2];
        uint256[] memory t = new uint256[](4);
        uint256 owed;
        for (uint256 j; j < a.length; ++j) {
            uint256[] memory sh = new uint256[](4);
            for (uint8 i; i < 4; ++i) {
                sh[i] = m.shares(a[j], i);
                t[i] += sh[i];
            }
            owed += MarketSettlement.voidOwed(sh, v);
        }
        uint256 reserve = MarketSettlement.voidReserve(t, v);
        assertLe(owed, reserve, "per-account floors fit in the reserve");
        assertLe(reserve, m.cash(), "any simplex v: L_void <= cash, so the pool loses at most the budget");
    }

    // ------------------------------------------------------------ a tie and a corporate action pay the opening prices

    /// @dev n opening prices of at least 2% that sum to 1e18 exactly, from very even to very uneven.
    function _randomPrior(uint256 seed, uint256 n) internal pure returns (uint256[] memory p) {
        p = new uint256[](n);
        uint256 left = 1e18 - n * 2e16;
        for (uint256 i; i < n; ++i) {
            uint256 part = i + 1 == n ? left : uint256(keccak256(abi.encode(seed, "prior", i))) % (left + 1);
            p[i] = 2e16 + part;
            left -= part;
        }
    }

    struct Money {
        uint256 cash;
        uint256 escrow;
        uint256 hi;
        uint256 reserve;
        uint256 returned;
    }

    /// The pool never gets back less than its budget, whatever was traded, by whom, in which order, with any discount, any
    /// builder, two to eight outcomes and any opening prices. The four conditions behind it are asserted one by one.
    /// forge-config: default.fuzz.runs = 1000
    /// forge-config: release.fuzz.runs = 100000
    function testFuzz_corpAction_poolKeepsItsBudget(uint256 seed, uint8 outcomes, uint96 budget, uint16 cut) public {
        _poolKeepsItsBudget(CORP_ACTION, seed, outcomes, budget, cut);
    }

    /// The same for a tie (C43).
    /// forge-config: default.fuzz.runs = 1000
    /// forge-config: release.fuzz.runs = 100000
    function testFuzz_tie_poolKeepsItsBudget(uint256 seed, uint8 outcomes, uint96 budget, uint16 cut) public {
        _poolKeepsItsBudget(TIE_ZONE, seed, outcomes, budget, cut);
    }

    function _poolKeepsItsBudget(uint8 reason, uint256 seed, uint8 outcomes, uint96 budget, uint16 cut) internal {
        uint256 n = bound(outcomes, 2, 8);
        budget = uint96(bound(budget, lowBudget, highBudget));
        uint256[] memory prior = _randomPrior(seed, n);
        IMarketFactory.Kind kind = n == 2 ? IMarketFactory.Kind.ABOVE : IMarketFactory.Kind.RANGE;
        LMSRMarket m = _market(kind, prior, budget);
        address[] memory a = _actors(m, 6, "ca");
        for (uint256 i; i < 3; ++i) {
            stakingMock.set(a[i], uint16(bound(cut, 0, 3_000)));
        }
        _randomTrades(m, a, seed, seed % 60, builder);
        Money memory x;
        (x.cash, x.escrow, x.hi) = (m.cash(), m.feeEscrow(), m.liability());
        vm.warp(CLOSE + 301);
        vm.prank(oracle);
        m.voidMarket(reason);

        // 1. The prices are the opening prices and sum to 1e18. 2. The reserve is made from the same prices, rounded up.
        (,, uint256[] memory v) = m.finalInfo();
        uint256 sum;
        uint256 owed;
        for (uint256 k; k < n; ++k) {
            assertEq(v[k], prior[k]);
            sum += v[k];
            uint256 t;
            for (uint256 i; i < a.length; ++i) {
                t += m.shares(a[i], uint8(k));
            }
            owed += (t * v[k] + 1e18 - 1) / 1e18;
        }
        assertEq(sum, 1e18);
        x.reserve = m.liability();
        assertEq(x.reserve, owed);
        assertGe(x.cash, uint256(budget) + x.reserve, "buyers have paid what the void pays, and the budget is whole");
        assertLe(x.reserve, x.hi + n - 1, "at most n - 1 units above the worst case that the pool counted");

        // 3. Claims round down, so they fit in the reserve. 4. Fees come back from the escrow alone, to the unit.
        uint256 fees;
        for (uint256 i; i < a.length; ++i) {
            uint256 paid = m.feesPaid(a[i]);
            uint256 before = usdg.balanceOf(a[i]);
            m.claim(a[i]);
            assertGe(usdg.balanceOf(a[i]) - before, paid);
            fees += paid;
        }
        assertEq(fees, x.escrow);
        assertEq(m.feeEscrow(), 0);
        assertLe(m.paidOut(), x.reserve);
        m.sweep();
        (, x.returned,,) = pool.swept(address(m));
        assertGe(x.returned, budget, "the pool gets its budget back");
        assertEq(usdg.balanceOf(address(m)), x.reserve - m.paidOut(), "only the rounding stays");
    }

    /// Without a trade a tie or a corporate action gives the budget back to the unit.
    function test_tieAndCorpAction_untraded() public {
        for (uint8 reason = TIE_ZONE; reason <= CORP_ACTION; ++reason) {
            vm.warp(CREATED);
            LMSRMarket m = _market(IMarketFactory.Kind.RANGE, _randomPrior(7, 8), BUDGET);
            vm.warp(CLOSE);
            vm.prank(oracle);
            m.voidMarket(reason);
            m.sweep();
            (, uint256 returned,,) = pool.swept(address(m));
            assertEq(returned, BUDGET);
        }
    }

    /// Only TIE_ZONE and CORP_ACTION pay the opening prices: every other reason of the oracle still pays the hour before
    /// the halt.
    function test_onlyTieAndCorpActionPayTheOpeningPrices() public {
        uint8[6] memory reason = [3, 4, 5, 6, 8, 10];
        for (uint256 i; i < 6; ++i) {
            vm.warp(CREATED);
            LMSRMarket m = _market(IMarketFactory.Kind.ABOVE, _uniform(2), BUDGET);
            _buy(m, bob, 1, _scaled(500));
            vm.warp(HALT);
            uint256 last = m.prices()[1];
            vm.prank(oracle);
            m.voidMarket(reason[i]);
            (,, uint256[] memory v) = m.finalInfo();
            if (reason[i] == TIE_ZONE || reason[i] == CORP_ACTION) assertEq(v[1], 5e17);
            else assertApproxEqAbs(v[1], last, 1);
        }
    }

    function test_void_lastMinutePush_unprofitable() public {
        LMSRMarket m = _market(IMarketFactory.Kind.ABOVE, _uniform(2), BUDGET);
        address[] memory s = _actors(m, 1, "pusher");
        uint256 start = _balances(s);
        vm.warp(HALT - 60);
        _buy(m, s[0], 1, m.config().bWad * 45 / 10 / 1e12); // 4.5 b in one trade: YES to about 0.989
        assertGt(m.prices()[1], 98e16);
        _voidAtHalt(m);
        (,, uint256[] memory v) = m.finalInfo();
        assertLt(v[1], 52e16, "a 60 s push moves the 60 min TWAP by about 1/60");
        _claimAll(m, s);
        assertLt(_balances(s), start, "the push loses money");
    }

    function test_guardianVoid_lifetimeTWAP() public {
        LMSRMarket m = _market(IMarketFactory.Kind.ABOVE, _uniform(2), BUDGET);
        uint64 stop = CREATED + 20_000; // before the halt
        vm.warp(stop - 60);
        _buy(m, bob, 1, m.config().bWad * 45 / 10 / 1e12); // YES to about 0.989
        vm.warp(stop);
        m.voidMarket(GUARDIAN);
        (,, uint256[] memory v) = m.finalInfo();
        assertLe(v[1] - 5e17, uint256(60) * 1e18 / 20_000, "moves v by at most pushDuration / lifetime");
    }

    /// The void properties say something only if the random trades happen. Forty campaigns of 60 steps, half with four
    /// even outcomes and half with eight uneven ones.
    function test_randomTrades_mostSucceed() public {
        uint256 tried;
        uint256 done;
        for (uint256 i; i < 40; ++i) {
            vm.warp(CREATED);
            uint256[] memory prior = i % 2 == 0 ? _uniform(4) : _randomPrior(i, 8);
            LMSRMarket m = _market(IMarketFactory.Kind.RANGE, prior, BUDGET);
            uint256[2] memory tally = _randomTrades(m, _actors(m, 6, "rt"), i, 60);
            (tried, done) = (tried + tally[0], done + tally[1]);
        }
        emit log_named_uint("tried", tried);
        emit log_named_uint("done", done);
        assertGt(done * 10, tried * 8, "more than eight in ten");
    }
}

/// @notice The same with markets of 4 USDG, and budgets of 4 to 140 USDG for a corporate action.
/// forge-config: default.fuzz.runs = 500
/// forge-config: release.fuzz.runs = 100000
contract LMSRMarketVoidPropsSmallTest is LMSRMarketVoidPropsTest {
    constructor() {
        (BUDGET, lowBudget, highBudget) = (4e6, 4e6, 140e6);
    }
}
