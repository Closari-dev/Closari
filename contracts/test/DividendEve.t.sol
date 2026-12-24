// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {LMSRMarket} from "../src/LMSRMarket.sol";
import {ILMSRMarket} from "../src/interfaces/ILMSRMarket.sol";
import {ISettlementOracle} from "../src/interfaces/ISettlementOracle.sol";
import {IStockTokenAllowList} from "../src/interfaces/IStockTokenAllowList.sol";
import {PoolFixture} from "./utils/PoolFixture.sol";

/// @notice The evening before a dividend step, with the real pool, router, markets and oracle and the launch template
///         (finding M-1 of the audit of 2026-12-23). FRI is listed ten minutes after THU's bell. bob, an ordinary
///         trader, takes a position. A minute before 21:00 ET alice pushes every price; at 21:00 the token stops all
///         trading, so nobody can trade the push back and it stands through the whole void window.
contract DividendEveTest is PoolFixture {
    enum End {
        Step, // the multiplier changes: CORP_ACTION
        Pause, // the token's oracle is paused and still is at settlement, no change staged in the window: ORACLE_PAUSED
        Expired, // the multiplier changes and nobody settles for two hours: NO_PRICE
        Guardian, // the multiplier changes and the guardian voids the day before the open: GUARDIAN
        PauseGuardian, // the pause, and the guardian voids `voidAfter` later: GUARDIAN
        LatePause // the pause comes after trading has ended, foreseen by nobody: ORACLE_PAUSED
    }

    enum Alice {
        Away,
        Pushes, // buys the dear side to about 0.98
        BuysCheap // the price has moved: she buys what trades under its opening price
    }

    struct Result {
        uint8 reason;
        int256 alice;
        int256 bob;
        int256 pool;
    }

    uint64 internal constant EVE = THU_CLOSE + 5 hours; // 21:00 ET
    uint64 internal voidAfter;
    uint96 internal budgetLow = 140e6;
    uint96 internal budgetHigh = 250e6;

    function _launch(uint96 budget) internal returns (LMSRMarket[3] memory m) {
        int16[] memory e = new int16[](2);
        (e[0], e[1]) = (-150, 150);
        IStockTokenAllowList.Asset memory a = _asset(true, budget);
        vm.startPrank(timelock);
        factory.setTemplate(e, e);
        factory.setFees(25, 250);
        hp.setLimits(500, 5_000, 25);
        allowList.setAsset(address(nvda), a);
        vm.stopPrank();
        vm.warp(THU_CLOSE + 10 minutes);
        address[] memory mk = _fund(_listAt(FRI, NVDA_PRICE));
        for (uint256 i; i < 3; ++i) {
            m[i] = LMSRMarket(mk[i]);
        }
    }

    function _buy(LMSRMarket m, address who, uint8 k, uint256 sh) internal {
        vm.prank(who);
        m.buy(k, sh, type(uint256).max, type(uint64).max, address(0));
    }

    /// @dev Buys outcome k in small steps until its price reaches `target`.
    function _pushTo(LMSRMarket m, address who, uint8 k, uint256 target) internal {
        uint256 step = m.config().bWad / 1e12 / 20;
        while (m.prices()[k] < target) {
            _buy(m, who, k, step);
        }
    }

    /// @param bobTo The price to which bob buys the likely outcome of each market.
    function _evening(uint96 budget, uint256 bobTo, Alice what, End end) internal returns (Result memory r) {
        LMSRMarket[3] memory m = _launch(budget);
        uint8[3] memory likely = [1, 0, 1]; // over the low strike, not over the high one, inside the range
        uint8[3] memory other = [0, 1, 0];
        (r.alice, r.bob, r.pool) = (-_usdg(alice), -_usdg(bob), -int256(hp.freeCash() + hp.reserved()));
        vm.warp(THU_CLOSE + 2 hours);
        for (uint256 i; i < 3; ++i) {
            _pushTo(m[i], bob, likely[i], bobTo);
        }
        vm.warp(EVE - 1 minutes);
        for (uint256 i; i < 3; ++i) {
            if (what == Alice.Pushes) _pushTo(m[i], alice, other[i], 98e16);
            if (what == Alice.BuysCheap) _pushTo(m[i], alice, other[i], m[i].config().priorWad[other[i]]);
        }
        vm.warp(EVE);
        if (end == End.LatePause) vm.warp(FRI_OPEN + 1 hours);
        if (end == End.Step || end == End.Expired || end == End.Guardian) nvda.setMultiplier(1.002e18);
        else nvda.setOraclePaused(true);
        vm.prank(bob);
        bytes4 stop = end == End.LatePause ? ILMSRMarket.Halted.selector : ILMSRMarket.CorporateActionVisible.selector;
        vm.expectRevert(stop); // bob cannot trade the push back
        m[0].sell(1, 1, 0, type(uint64).max, address(0));

        if (end == End.Guardian || end == End.PauseGuardian) {
            vm.warp(end == End.Guardian ? FRI_OPEN - 1 hours : EVE + voidAfter);
            for (uint256 i; i < 3; ++i) {
                vm.prank(guardian);
                factory.guardianVoid(address(m[i]), keccak256("step"));
            }
        } else if (end == End.Expired) {
            vm.warp(FC + so.SETTLE_WINDOW() + 1);
            so.voidExpired(address(nvda), FRI);
            so.settleMarkets(address(nvda), FRI, 0, 3);
        } else {
            _closeAndSettleFri(NVDA_PRICE);
        }
        for (uint256 i; i < 3; ++i) {
            m[i].claim(alice);
            m[i].claim(bob);
            m[i].sweep();
            assertLe(usdg.balanceOf(address(m[i])), 5, "nothing but dust stays in the market");
        }
        (, r.reason,) = m[0].finalInfo();
        r.alice += _usdg(alice);
        r.bob += _usdg(bob);
        r.pool += int256(hp.freeCash() + hp.reserved());
    }

    function _usdg(address a) internal view returns (int256) {
        return int256(usdg.balanceOf(a));
    }

    function _show(string memory name, Result memory r) internal {
        emit log_named_int(string.concat(name, ": alice, 0.01 USDG"), r.alice / 1e4);
        emit log_named_int("    bob", r.bob / 1e4);
        emit log_named_int("    pool", r.pool / 1e4);
    }

    /// The finding: at the averages of the last hour the push took 372 of a day's 420 USDG from the pool and 298 from
    /// bob. A step of the token pays the opening prices, which nobody can push.
    function test_pushBeforeTheStep_losesMoney() public {
        uint256 snap = vm.snapshotState();
        uint96[2] memory budget = [budgetLow, budgetHigh];
        for (uint256 i; i < 2; ++i) {
            Result memory quiet = _evening(budget[i], 80e16, Alice.Away, End.Step);
            vm.revertToState(snap);
            Result memory r = _evening(budget[i], 80e16, Alice.Pushes, End.Step);
            vm.revertToState(snap);
            _show("step, nobody pushes", quiet);
            _show("step, alice pushes", r);
            assertEq(r.reason, uint8(ISettlementOracle.VoidReason.CORP_ACTION));
            assertLt(r.alice, 0, "the push loses");
            assertEq(r.bob, quiet.bob, "and takes nothing from bob");
            assertGe(r.pool, 0, "the pool has its whole budget back");
            assertGe(quiet.pool, 0);
        }
    }

    /// What the opening prices do not solve: bob bought when the price had moved. Whoever foresees the step buys the
    /// other side under its opening price and is paid that price, by bob and never by the pool.
    function test_limit_foreseenStep_paidByEarlierBuyers_neverByThePool() public {
        uint256 snap = vm.snapshotState();
        uint96[2] memory budget = [budgetLow, budgetHigh];
        for (uint256 i; i < 2; ++i) {
            Result memory quiet = _evening(budget[i], 93e16, Alice.Away, End.Step);
            vm.revertToState(snap);
            Result memory r = _evening(budget[i], 93e16, Alice.BuysCheap, End.Step);
            vm.revertToState(snap);
            _show("moved price, alice away", quiet);
            _show("moved price, alice buys the cheap side", r);
            assertGt(r.alice, 0);
            assertGe(r.pool, 0);
            assertLe(r.alice, -r.bob, "bob pays it");
            assertEq(r.bob, quiet.bob, "he would have lost the same without her: then the pool keeps it");
        }
    }

    /// The same push when the issuer pauses the token's oracle and the pause lasts until settlement, with no change of
    /// the multiplier in the window: ORACLE_PAUSED.
    function test_pushBeforeAPause() public {
        uint256 snap = vm.snapshotState();
        uint96[2] memory budget = [budgetLow, budgetHigh];
        for (uint256 i; i < 2; ++i) {
            Result memory quiet = _evening(budget[i], 80e16, Alice.Away, End.Pause);
            vm.revertToState(snap);
            Result memory r = _evening(budget[i], 80e16, Alice.Pushes, End.Pause);
            vm.revertToState(snap);
            _show("pause, nobody pushes", quiet);
            _show("pause, alice pushes", r);
            assertEq(r.reason, uint8(ISettlementOracle.VoidReason.ORACLE_PAUSED));
            assertGt(r.alice, 0, "KNOWN: a pause still pays the averages");
        }
    }

    /// The other two ways a stepped day can end pay the averages too. One settleClose within two hours of the bell
    /// prevents the one (the keeper sends it at 16:05:01), and the guardian must not use the other after a step.
    function test_push_expiredOrGuardianVoidAfterTheStep_stillPaysTheAverages() public {
        uint256 snap = vm.snapshotState();
        Result memory e = _evening(budgetLow, 80e16, Alice.Pushes, End.Expired);
        vm.revertToState(snap);
        Result memory g = _evening(budgetLow, 80e16, Alice.Pushes, End.Guardian);
        _show("step, nobody settles, voidExpired", e);
        _show("step, guardian void", g);
        assertEq(e.reason, uint8(ISettlementOracle.VoidReason.NO_PRICE));
        assertEq(g.reason, uint8(ISettlementOracle.VoidReason.GUARDIAN));
        assertGt(e.alice, 0);
        assertGt(g.alice, 0);
    }

    /// The remedy for a pause before the open: a guardian void soon after it. It pays the averages of the whole life, in
    /// which a push of one minute hardly counts at the beginning.
    function test_pushBeforeAPause_promptGuardianVoid_takesTheGain() public {
        uint256 snap = vm.snapshotState();
        uint64[4] memory wait = [uint64(10 minutes), 1 hours, 3 hours, 11 hours];
        int256 before = type(int256).min;
        for (uint256 i; i < 4; ++i) {
            voidAfter = wait[i];
            Result memory r = _evening(budgetLow, 80e16, Alice.Pushes, End.PauseGuardian);
            vm.revertToState(snap);
            _show(string.concat("pause, void after min ", vm.toString(wait[i] / 60)), r);
            assertEq(r.reason, uint8(ISettlementOracle.VoidReason.GUARDIAN));
            assertGt(r.alice, before, "every hour helps her");
            before = r.alice;
            if (wait[i] <= 3 hours) assertLt(r.alice, 0, "within three hours the push loses");
            assertGt(r.pool, 0);
        }
    }

    /// Why a pause does not pay the opening prices: it can come after trading has ended, foreseen by nobody. Then an
    /// honest trader is paid at the prices of the last hour, which is what the shares were worth.
    function test_unforeseenPauseAfterTheOpen_paysAnHonestTraderTheAverages() public {
        uint256 snap = vm.snapshotState();
        uint256[4] memory bobTo = [uint256(70e16), 80e16, 93e16, 97e16];
        for (uint256 i; i < 4; ++i) {
            Result memory r = _evening(budgetLow, bobTo[i], Alice.Away, End.LatePause);
            vm.revertToState(snap);
            Result memory opening = _evening(budgetLow, bobTo[i], Alice.Away, End.Step); // what the opening prices would pay
            vm.revertToState(snap);
            _show(string.concat("late pause, bob to ", vm.toString(bobTo[i] / 1e16)), r);
            _show("    at the opening prices", opening);
            assertEq(r.reason, uint8(ISettlementOracle.VoidReason.ORACLE_PAUSED));
            assertGt(r.bob, 0);
            assertLt(opening.bob, 0);
        }
    }
}

/// @notice The same with markets of 3 and 5 USDG and a pool of 100.
contract DividendEveSmallTest is DividendEveTest {
    constructor() {
        (BUDGET, SEED, MAX_BUDGET_BPS) = (4e6, 100e6, 500);
        (budgetLow, budgetHigh) = (3e6, 5e6);
    }
}
