// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {HousePool} from "../src/HousePool.sol";
import {LMSRMarket} from "../src/LMSRMarket.sol";
import {MarketFactory} from "../src/MarketFactory.sol";
import {IHousePool} from "../src/interfaces/IHousePool.sol";
import {ILMSRMarket} from "../src/interfaces/ILMSRMarket.sol";
import {IMarketFactory} from "../src/interfaces/IMarketFactory.sol";
import {IStockTokenAllowList} from "../src/interfaces/IStockTokenAllowList.sol";
import {MockProxy} from "./mocks/MockProxy.sol";
import {SmallPoolFixture} from "./utils/SmallPoolFixture.sol";

/// @notice Tests taken from the second internal review of the open pool (2026-12-24): the launch, with outside
///         depositors up to 10,000 USDG.
abstract contract PoolReviewBase is SmallPoolFixture {
    address internal mal = makeAddr("mallory");
    address internal vic = makeAddr("victim");
    address internal w3 = makeAddr("w3");

    function _launch() internal {
        vm.startPrank(timelock);
        hp.setLimits(500, 2_000, 25);
        hp.setDepositCap(10_000e6);
        vm.stopPrank();
    }

    function _in(address who, uint256 a) internal returns (uint256 sh) {
        usdg.mint(who, a);
        vm.startPrank(who);
        usdg.approve(address(hp), type(uint256).max);
        sh = hp.deposit(a, who, 0);
        vm.stopPrank();
    }

    function _val(address who) internal view returns (uint256) {
        return hp.balanceOf(who) * hp.navInstant() / hp.totalSupply();
    }

    function _q(address who, uint256 sh) internal {
        vm.prank(who);
        hp.requestWithdraw(sh, who);
    }

    function _push(address m, address who, uint8 k, uint256 target) internal {
        uint256 step = LMSRMarket(m).config().bWad / 1e12 / 100;
        while (LMSRMarket(m).prices()[k] < target) _buy(m, who, k, step);
    }

    function _sellAll(address m, address who, uint8 k) internal {
        uint256 sh = LMSRMarket(m).shares(who, k);
        vm.prank(who);
        LMSRMarket(m).sell(k, sh, 0, type(uint64).max, address(0));
    }

    function _settleAndSweep(address[] memory mk, int256 px) internal {
        _settleAll(px);
        _finish(mk);
    }

    /// distributes what resolved, sweeps all
    function _finish(address[] memory mk) internal {
        for (uint256 i; i < mk.length; ++i) {
            if (LMSRMarket(mk[i]).state() == ILMSRMarket.State.Resolved) fr.distribute(mk[i]);
            LMSRMarket(mk[i]).sweep();
        }
    }
}

contract PoolReviewTest is PoolReviewBase {
    // ------------------------------------------------------------ what holds up the queue and the listing

    /// KNOWN (triage): while USDG's issuer has frozen the router, fees cannot be distributed, so the sweep of a resolved
    /// market waits, and with it the queue and deposits. Whoever is outside the queue still leaves.
    function test_frozenRouter_stopsQueueDepositsAndListings() public {
        _launch();
        address[] memory mk = _friday();
        _in(vic, 100e6);
        _buy(mk[0], alice, 1, 1e6);
        _q(vic, hp.balanceOf(vic));
        usdg.setFrozen(address(fr), true);
        _settleAll(NVDA_PRICE * 103 / 100);
        vm.expectRevert();
        fr.distribute(mk[0]);
        vm.expectRevert(HousePool.FeesFirst.selector);
        LMSRMarket(mk[0]).sweep();
        vm.prank(lister);
        vm.expectRevert(MarketFactory.SweepsPending.selector);
        factory.listDay(address(nvda), MON);
        vm.warp(block.timestamp + 365 days);
        vm.expectRevert(IHousePool.MarketsTrading.selector);
        hp.processQueue(1);
        vm.prank(seeder);
        vm.expectRevert(IHousePool.DepositsFrozen.selector);
        hp.deposit(1e6, seeder, 0);
        uint256 sh = hp.balanceOf(seeder) * 8 / 10;
        vm.prank(seeder);
        hp.withdrawInstant(sh, seeder, 0); // who is not in the queue still leaves
    }

    /// KNOWN (triage): one stock is listed and traded, another only a day later. A request that is due by then cannot be
    /// paid while the first one trades, and it blocks the second listing.
    function test_stockListedADayLate_waitsForADueRequest() public {
        _launch();
        vm.warp(FC + 600);
        _post(NVDA_PRICE);
        _in(mal, 11e6);
        _q(mal, hp.balanceOf(mal));
        vm.prank(lister);
        address[] memory m = _fund(factory.listDay(address(nvda), MON));
        _buy(m[0], alice, 1, 1);
        vm.warp(block.timestamp + 24 hours);
        _post(NVDA_PRICE);
        vm.prank(lister);
        vm.expectRevert(IMarketFactory.QueuePending.selector);
        factory.listDay(address(tsla), MON);
        vm.expectRevert(IHousePool.MarketsTrading.selector);
        hp.processQueue(9);
    }

    /// KNOWN (triage): nearly everything is queued and the others hold less than the day needs.
    function test_whaleInTheQueue_andHardlyAnyOtherMoney_listingWaits() public {
        _launch();
        _in(mal, 9_900e6);
        vm.prank(seeder);
        hp.withdrawInstant(93e6, seeder, 0); // the others hold 7
        vm.warp(FC + 600);
        _post(NVDA_PRICE);
        _q(mal, hp.balanceOf(mal));
        vm.startPrank(lister);
        for (uint256 i; i < 3; ++i) {
            factory.listDay(stocks[i], MON);
        }
        vm.expectRevert(IHousePool.QueueFirst.selector);
        factory.listDay(stocks[3], MON);
        vm.stopPrank();
    }

    /// forge-config: default.fuzz.runs = 500
    /// forge-config: release.fuzz.runs = 100000
    function testFuzz_gasStarvedPayout_neverBecomesADebt(uint256 g) public {
        _launch();
        _in(mal, 1_000e6);
        _q(mal, hp.balanceOf(mal));
        vm.warp(block.timestamp + 24 hours);
        g = bound(g, 30_000, 400_000);
        (bool ok,) = address(hp).call{gas: g}(abi.encodeCall(hp.processQueue, (1)));
        if (!ok) assertEq(hp.queueHead(), 0, "nothing was half done");
        assertEq(hp.owedTotal(), 0);
    }

    // ------------------------------------------------------------ what the team's keys could do (triage)

    /// KNOWN: the owner alone, after the delay, with a feed of their own and the limits at the hard caps.
    function test_known_ownerAlone_oneDay() public {
        _launch();
        _in(vic, 9_900e6);
        vm.warp(FRI_OPEN - 3 hours);
        MockProxy evil = new MockProxy(8, "evil");
        evil.push(NVDA_PRICE, block.timestamp);
        vm.startPrank(timelock);
        hp.setLimits(500, 5_000, 100);
        int16[] memory s = new int16[](8);
        for (uint256 i; i < 8; ++i) {
            s[i] = int16(int256(i)) * 100 - 350;
        }
        factory.setTemplate(s, new int16[](0));
        IStockTokenAllowList.Asset memory a = _asset(true, 450e6);
        a.clFeed = address(evil);
        allowList.setAsset(address(nvda), a);
        vm.stopPrank();
        address[] memory mk = _fund(factory.listDay(address(nvda), FRI));
        uint256 t0 = usdg.balanceOf(alice);
        for (uint256 i; i < mk.length; ++i) {
            if (mk[i] != address(0)) _push(mk[i], alice, 1, 99e16);
        }
        uint256 paid = t0 - usdg.balanceOf(alice);
        uint80 rid = evil.push(NVDA_PRICE * 15 / 10, FC - 60);
        vm.warp(FS);
        so.settleClose(address(nvda), FRI, rid);
        so.settleMarkets(address(nvda), FRI, 0, 99);
        for (uint256 i; i < mk.length; ++i) {
            if (mk[i] == address(0)) continue;
            LMSRMarket(mk[i]).claim(alice);
            fr.distribute(mk[i]);
            LMSRMarket(mk[i]).sweep();
        }
        emit log_named_decimal_uint("capital used", paid, 6);
        emit log_named_decimal_int("attacker profit", int256(usdg.balanceOf(alice)) - int256(t0), 6);
        emit log_named_decimal_uint("pool of 10,000 after one day", hp.navInstant(), 6);
        assertGt(hp.navInstant(), 5_000e6, "never more than the hard cap for all open markets");
        assertLt(hp.navInstant(), 8_000e6);
    }

    /// KNOWN: owner and guardian together need neither a false feed nor a close.
    function test_known_ownerAndGuardian_oneMorning() public {
        _launch();
        _in(vic, 9_900e6);
        vm.warp(FRI_OPEN - 3 hours);
        _post(NVDA_PRICE);
        int16[] memory s = new int16[](8);
        for (uint256 i; i < 8; ++i) {
            s[i] = int16(int256(i)) * 100 - 350;
        }
        vm.startPrank(timelock);
        hp.setLimits(500, 5_000, 100);
        factory.setTemplate(s, new int16[](0));
        vm.stopPrank();
        for (uint256 k; k < 3; ++k) {
            IStockTokenAllowList.Asset memory a = _asset(true, uint96(hp.navInstant() * 300 / 10_000));
            vm.prank(timelock);
            allowList.setAsset(stocks[k], a);
            address[] memory mk = _fund(factory.listDay(stocks[k], FRI));
            for (uint256 i; i < mk.length; ++i) {
                if (mk[i] != address(0)) _coarse(mk[i]);
            }
            vm.warp(block.timestamp + 5 minutes);
            for (uint256 i; i < mk.length; ++i) {
                if (mk[i] == address(0)) continue;
                vm.prank(guardian);
                factory.guardianVoid(mk[i], 0);
                LMSRMarket(mk[i]).claim(alice);
                LMSRMarket(mk[i]).sweep();
            }
            emit log_named_decimal_uint("pool after token", hp.navInstant(), 6);
        }
        assertLt(hp.navInstant(), 7_000e6);
    }

    function _coarse(address m) internal {
        uint256 step = LMSRMarket(m).config().bWad / 1e12 / 4;
        while (LMSRMarket(m).prices()[1] < 985e15) _buy(m, alice, 1, step);
    }

    // ------------------------------------------------------------ the smallest markets

    /// Markets from one share of liquidity up: the budget bounds the loss.
    /// forge-config: default.fuzz.runs = 500
    /// forge-config: release.fuzz.runs = 100000
    function testFuzz_smallestMarkets_loseOneBudgetAtMost(uint256 seed) public {
        _launch();
        vm.warp(FRI_OPEN - 3 hours);
        _post(NVDA_PRICE);
        uint96 budget = uint96(bound(seed, 2e6, 4.5e6));
        int16[] memory s = new int16[](1);
        s[0] = int16(int256(bound(seed >> 40, 0, 700)) - 350);
        vm.startPrank(timelock);
        factory.setTemplate(s, new int16[](0));
        allowList.setAsset(address(nvda), _asset(true, budget));
        vm.stopPrank();
        address m;
        try factory.listDay(address(nvda), FRI) returns (address[] memory one) {
            m = _fund(one)[0];
        } catch {
            return;
        }
        assertGe(LMSRMarket(m).config().bWad, 1e18);
        uint256 t0 = usdg.balanceOf(alice) + usdg.balanceOf(bob);
        uint256 r = _trades(m, seed, budget);
        uint80 rid = _roundAt(NVDA_PRICE * int256(850 + r % 300) / 1000, FC - 60);
        vm.warp(FS);
        so.settleClose(address(nvda), FRI, rid);
        so.settleMarkets(address(nvda), FRI, 0, 1);
        LMSRMarket(m).claim(alice);
        LMSRMarket(m).claim(bob);
        address[] memory mk = new address[](1);
        mk[0] = m;
        _finish(mk);
        assertGe(hp.navInstant() + budget, 100e6, "one budget at most");
        assertLe(usdg.balanceOf(alice) + usdg.balanceOf(bob), t0 + budget);
        assertLe(usdg.balanceOf(m), 4);
        assertEq(hp.tradedLiveMarkets(), 0);
    }

    function _trades(address m, uint256 r, uint256 budget) internal returns (uint256) {
        uint256 b = LMSRMarket(m).config().bWad / 1e12;
        for (uint256 i; i < 25; ++i) {
            r = uint256(keccak256(abi.encode(r)));
            address t = r % 2 == 0 ? alice : bob;
            uint8 o = uint8((r >> 8) % 2);
            uint256 held = LMSRMarket(m).shares(t, o);
            uint256 sz = 1 + (r >> 16) % ((r >> 200) % 4 == 0 ? 50 : 4 * b);
            vm.prank(t);
            if (held != 0 && (r >> 100) % 2 == 0) {
                try LMSRMarket(m).sell(o, 1 + sz % held, 0, type(uint64).max, address(0)) {} catch {}
            } else {
                try LMSRMarket(m).buy(o, sz, type(uint256).max, type(uint64).max, address(0)) {} catch {}
            }
            assertLe(hp.sumWorst(), budget + 2 * (i + 1), "rounding only");
            assertGe(hp.sumBest(), budget);
        }
        return r;
    }
}

contract PoolReviewDaysTest is PoolReviewBase {
    uint256 internal rs;
    uint256[3] internal tally; // deposits, exits and requests, trades that went through
    uint256 internal constant BUDGETS = 12e6;

    function _r(uint256 n) internal returns (uint256) {
        rs = uint256(keccak256(abi.encode(rs)));
        return rs % n;
    }

    function _pps() internal view returns (uint256) {
        return hp.navInstant() * 1e18 / hp.totalSupply();
    }

    function _stepDeposit(address who) internal {
        uint256 a = 1 + _r(_r(2) == 0 ? 300e6 : 5_000e6);
        if (hp.navDeposit() + a > 10_000e6 || block.timestamp >= hp.freezeFrom()) return;
        uint256 before = _pps();
        uint256 v0 = _val(who);
        _in(who, a);
        ++tally[0];
        assertLe(_val(who), v0 + a, "a deposit never gains");
        assertGe(_pps(), before, "a deposit never takes from the others");
        assertLe(hp.navDeposit(), 10_000e6);
    }

    function _stepExit(address who, bool queue) internal {
        uint256 b = hp.balanceOf(who);
        if (b == 0) return;
        uint256 before = _pps();
        uint256 sh = 1 + _r(b);
        vm.prank(who);
        if (queue) {
            try hp.requestWithdraw(sh, who) {
                ++tally[1];
            } catch {}
        } else {
            try hp.withdrawInstant(sh, who, 0) {
                ++tally[1];
            } catch {}
        }
        assertGe(_pps(), before, "an exit never takes from the others");
    }

    function _stepTrade(address m, address t) internal {
        if (block.timestamp >= FRI_OPEN) return;
        uint8 o = uint8(_r(2));
        uint256 held = LMSRMarket(m).shares(t, o);
        uint256 sz = _r(12e6);
        bool sell = held != 0 && _r(3) == 0;
        if (sell) sz %= held;
        vm.prank(t);
        if (sell) {
            try LMSRMarket(m).sell(o, 1 + sz, 0, type(uint64).max, address(0)) {
                ++tally[2];
            } catch {}
        } else {
            try LMSRMarket(m).buy(o, 1 + sz, type(uint256).max, type(uint64).max, address(0)) {
                ++tally[2];
            } catch {}
        }
        // Each trade rounds for the market and leaves less than two spare units there. After a round trip they are cash of the
        // pool that no trader has a claim on, so the worst case can stand that much above the budgets (release run, 2026-12-24).
        assertLe(hp.sumWorst(), BUDGETS + 2 * tally[2], "worst is above the budgets by the trades' rounding at most");
        assertGe(hp.sumBest(), BUDGETS, "best is never under the budgets");
    }

    /// Any order of deposits, exits, requests and trades, then the day settles, everybody claims and leaves.
    /// forge-config: default.fuzz.runs = 1000
    /// forge-config: release.fuzz.runs = 100000
    function testFuzz_randomDays(uint256 seed) public {
        _day(seed);
    }

    /// What the release run of 2026-12-24 found: round trips leave spare units, so the worst case stands above the budgets.
    function test_roundTrips_leaveSpareUnitsInTheWorstCase() public {
        _launch();
        address m = _friday()[0];
        for (uint256 i; i < 10; ++i) {
            _buy(m, alice, 1, 1e6);
            _sellAll(m, alice, 1);
        }
        assertGt(hp.sumWorst(), BUDGETS, "no trader has a claim on them");
        assertLe(hp.sumWorst(), BUDGETS + 2 * 20, "less than two units a trade");
    }

    /// The random days say something only if the outside depositors really come and go.
    function test_randomDays_depositorsComeAndGo() public {
        uint256 snap = vm.snapshotState();
        uint256[3] memory sum;
        for (uint256 i; i < 40; ++i) {
            _day(uint256(keccak256(abi.encode(i))));
            uint256[3] memory t = tally;
            vm.revertToState(snap);
            for (uint256 k; k < 3; ++k) {
                sum[k] += t[k];
            }
        }
        emit log_named_uint("deposits in 40 days", sum[0]);
        emit log_named_uint("exits and requests", sum[1]);
        emit log_named_uint("trades", sum[2]);
        assertGt(sum[0], 200);
        assertGt(sum[1], 200);
        assertGt(sum[2], 200);
    }

    function _day(uint256 seed) internal {
        rs = seed;
        _launch();
        address[3] memory lp = [mal, vic, w3];
        address[] memory mk = _friday();
        for (uint256 k; k < 40; ++k) {
            uint256 what = _r(10);
            address who = lp[_r(3)];
            if (what < 3) _stepDeposit(who);
            else if (what < 6) _stepExit(who, what == 5);
            else if (what < 9) _stepTrade(mk[_r(STOCKS)], _r(2) == 0 ? alice : bob);
            else vm.warp(block.timestamp + _r(20 minutes));
            assertGe(usdg.balanceOf(address(hp)), hp.freeCash() + hp.owedTotal());
        }
        uint256 lo = hp.navInstant();
        uint256 hi = hp.navDeposit();
        for (uint256 i; i < STOCKS; ++i) {
            hi += LMSRMarket(mk[i]).feeEscrow();
        }
        _settleAll(NVDA_PRICE * int256(950 + _r(100)) / 1000);
        for (uint256 i; i < STOCKS; ++i) {
            LMSRMarket(mk[i]).claim(alice);
            LMSRMarket(mk[i]).claim(bob);
        }
        _finish(mk);
        assertGe(hp.navInstant(), lo, "never under the worst case");
        assertLe(hp.navInstant(), hi, "never above the best case and the fees");
        for (uint256 i; i < STOCKS; ++i) {
            assertLe(usdg.balanceOf(mk[i]), 4, "dust in a market");
        }
        hp.processQueue(100);
        assertEq(hp.queuedShares(), 0, "the whole queue is paid after the sweep");
        address[4] memory all = [mal, vic, w3, seeder];
        for (uint256 i; i < 4; ++i) {
            uint256 b = hp.balanceOf(all[i]);
            if (b == 0) continue;
            vm.prank(all[i]);
            hp.withdrawInstant(b, all[i], 0);
        }
        assertEq(hp.totalSupply(), 1_000);
        assertEq(usdg.balanceOf(address(hp)), hp.freeCash());
    }
}
