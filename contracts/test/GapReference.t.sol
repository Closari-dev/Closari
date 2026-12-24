// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {IExchangeCalendar} from "../src/interfaces/IExchangeCalendar.sol";
import {IMarketFactory} from "../src/interfaces/IMarketFactory.sol";
import {ISettlementOracle} from "../src/interfaces/ISettlementOracle.sol";
import {ListingRuns} from "./utils/ListingRuns.sol";

/// @notice The strikes are set around the feed's price at the listing, whatever happened since the last close
///         (Chainlink settlement spec §8, C15). Real pool, router, markets and oracle: a listing after a missed day,
///         after a void day or hours after the close must end like the same trades on a listing from the right
///         reference.
contract GapReferenceTest is ListingRuns {
    enum Friday {
        Settled, // the run to compare with: FRI is listed and settles at the new price
        NotListed,
        EarlyClose, // 13:00 ET; the keeper does not list such a day
        Skipped // by the guardian
    }

    struct Day {
        int64 ref;
        uint80 refRound;
        ISettlementOracle.VoidReason dayVoid;
        bytes32 edges;
        int256 trader; // the trader's USDG over the day
        int256 pool; // the pool's USDG over the day
    }

    /// @dev Lists `d` now, buys one side of every market an hour before the open, and settles at `price`.
    function _tradedDay(uint32 d, uint64 close, bool up, int256 price) internal returns (Day memory r) {
        r.trader = -int256(usdg.balanceOf(alice));
        r.pool = -int256(usdg.balanceOf(address(hp)));
        address[] memory mk = _list(d);
        IMarketFactory.DayInfo memory info = factory.dayInfo(address(nvda), d);
        (r.ref, r.refRound) = (info.refPrice8, info.refRoundId);
        vm.warp(info.openTs - 1 hours);
        r.edges = keccak256(abi.encode(_buyAll(mk, up)));
        _finish(mk, d, close, price);
        r.dayVoid = so.closeResult(address(nvda), d).dayVoid;
        r.trader += int256(usdg.balanceOf(alice));
        r.pool += int256(usdg.balanceOf(address(hp)));
    }

    function _assertSame(Day memory a, Day memory right, string memory name) internal pure {
        assertEq(a.ref, right.ref, string.concat(name, ": reference"));
        assertEq(uint8(a.dayVoid), uint8(right.dayVoid), string.concat(name, ": day void"));
        assertEq(a.edges, right.edges, string.concat(name, ": strikes"));
        assertEq(a.trader, right.trader, string.concat(name, ": trader"));
        assertEq(a.pool, right.pool, string.concat(name, ": pool"));
        assertGt(a.refRound, 0, string.concat(name, ": the reference is a round"));
        assertGt(right.refRound, 0, string.concat(name, ": the reference is a round"));
    }

    /// @dev THU settles at $188.12, the token moves to `price` during FRI, and MON is traded.
    function _mondayAfter(Friday how, int256 price) internal returns (Day memory) {
        usdg.mint(alice, 1_000_000e6);
        uint64 close = FRI_CLOSE;
        if (how == Friday.EarlyClose) {
            close = FRI_OPEN + 12_600;
            uint32[] memory d = new uint32[](1);
            IExchangeCalendar.Session[] memory s = new IExchangeCalendar.Session[](1);
            (d[0], s[0]) = (FRI, IExchangeCalendar.Session(FRI_OPEN, close));
            vm.prank(timelock);
            calendar.setSessions(d, s);
        }
        _finish(_listAt(THU, NVDA_PRICE), THU, THU_CLOSE, NVDA_PRICE);
        if (how == Friday.Settled) {
            _finish(_list(FRI), FRI, FRI_CLOSE, price);
        } else {
            if (how == Friday.Skipped) {
                address[] memory t = new address[](1);
                uint32[] memory d = new uint32[](1);
                (t[0], d[0]) = (address(nvda), FRI);
                vm.prank(guardian);
                factory.setSkip(t, d, true);
                vm.expectRevert(abi.encodeWithSelector(IMarketFactory.DaySkipped.selector, address(nvda), FRI));
                factory.listDay(address(nvda), FRI);
            }
            vm.warp(close - 60);
            _post(price);
            vm.warp(close + so.SETTLE_DELAY() + 1);
        }
        return _tradedDay(MON, MON_CLOSE, false, price);
    }

    /// A trader who buys NO everywhere after a fall used to take the pool's budgets when the day before had no close:
    /// the strikes were set around the price of two days ago.
    function test_missedDay_listsLikeADayWithAClose() public {
        uint256 snap = vm.snapshotState();
        int256[3] memory fall = [int256(300), 500, 1_000];
        for (uint256 i; i < fall.length; ++i) {
            int256 price = NVDA_PRICE * (10_000 - fall[i]) / 10_000;
            Day memory right = _mondayAfter(Friday.Settled, price);
            vm.revertToState(snap);
            assertEq(right.ref, price);
            assertLt(right.trader, -int256(_scaled(1_000)), "NO on every market loses on the right strikes");
            for (uint256 how = 1; how <= uint256(type(Friday).max); ++how) {
                string memory name =
                    string.concat("-", vm.toString(uint256(fall[i])), " bps, FRI case ", vm.toString(how));
                Day memory got = _mondayAfter(Friday(how), price);
                vm.revertToState(snap);
                _assertSame(got, right, name);
            }
        }
    }

    /// @dev THU settles at `thu` and is swept. The token trades at `price` overnight, and FRI is listed late, three
    ///      hours before the open.
    function _listedNextMorning(int256 thu, int256 price) internal returns (Day memory) {
        usdg.mint(alice, 1_000_000e6);
        _finish(_listAt(THU, thu), THU, THU_CLOSE, thu);
        vm.warp(FRI_OPEN - 3 hours - 60);
        _post(price);
        vm.warp(FRI_OPEN - 3 hours);
        return _tradedDay(FRI, FRI_CLOSE, price > NVDA_PRICE, price);
    }

    /// A listing may be hours late: no keeper runs overnight, listing is paused in the evening, the withdrawal queue
    /// blocks it, or the day before settles late. The day before has a good close, but the token has moved since, for
    /// example after earnings, and strikes around that close would hand the pool's budgets to the obvious side.
    function test_lateListing_afterAnOvernightMove_listsAtTheMovedPrice() public {
        uint256 snap = vm.snapshotState();
        int256[6] memory move = [int256(-300), -500, -1_000, 300, 500, 1_000];
        for (uint256 i; i < move.length; ++i) {
            int256 price = NVDA_PRICE * (10_000 + move[i]) / 10_000;
            Day memory right = _listedNextMorning(price, price);
            vm.revertToState(snap);
            assertEq(right.ref, price);
            assertLt(right.trader, -int256(_scaled(1_000)), "the obvious side loses on the right strikes");
            Day memory got = _listedNextMorning(NVDA_PRICE, price);
            vm.revertToState(snap);
            _assertSame(got, right, string.concat("overnight ", vm.toString(move[i]), " bps"));
        }
    }

    /// @dev THU settles at `before`; FRI is listed there and the token ends it at `later`. MON and TUE are traded at
    ///      `later`.
    function _twoDaysAfter(int256 before, int256 later, bool up) internal returns (Day[2] memory r, uint8 friVoid) {
        usdg.mint(alice, 1_000_000e6);
        _finish(_listAt(THU, before), THU, THU_CLOSE, before);
        _finish(_list(FRI), FRI, FRI_CLOSE, later);
        friVoid = uint8(so.closeResult(address(nvda), FRI).dayVoid);
        r[0] = _tradedDay(MON, MON_CLOSE, up, later);
        r[1] = _tradedDay(TUE, TUE_CLOSE, up, later);
    }

    /// A real move beyond a factor of 2 voids its day (BAD_PRICE). The two days after it used to list at the old price
    /// and void as well, and the trader was paid the void prices of trades on the obvious side.
    function test_moveBeyondTheJumpGuard_voidsOneDayOnly() public {
        uint256 snap = vm.snapshotState();
        int256[2] memory pct = [int256(210), 45];
        for (uint256 i; i < pct.length; ++i) {
            int256 price = NVDA_PRICE * pct[i] / 100;
            string memory name = string.concat("price at ", vm.toString(uint256(pct[i])), "%");
            (Day[2] memory right, uint8 none) = _twoDaysAfter(price, price, pct[i] > 100);
            vm.revertToState(snap);
            assertEq(none, uint8(ISettlementOracle.VoidReason.NONE));
            assertLt(right[0].trader, -int256(_scaled(1_000)), "the obvious side loses on the right strikes");
            (Day[2] memory got, uint8 friVoid) = _twoDaysAfter(NVDA_PRICE, price, pct[i] > 100);
            vm.revertToState(snap);
            assertEq(friVoid, uint8(ISettlementOracle.VoidReason.BAD_PRICE), name);
            _assertSame(got[0], right[0], string.concat(name, ", MON"));
            _assertSame(got[1], right[1], string.concat(name, ", TUE"));
        }
    }
}

/// @notice The same with markets of 4 USDG and a pool of 100.
contract GapReferenceSmallTest is GapReferenceTest {
    constructor() {
        (BUDGET, SEED, MAX_BUDGET_BPS) = (4e6, 100e6, 500);
    }
}
