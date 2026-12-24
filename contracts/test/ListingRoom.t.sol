// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {LMSRMarket} from "../src/LMSRMarket.sol";
import {MarketFactory} from "../src/MarketFactory.sol";
import {IHousePool} from "../src/interfaces/IHousePool.sol";
import {ISettlementOracle} from "../src/interfaces/ISettlementOracle.sol";
import {MockStockToken} from "./mocks/MockStockToken.sol";
import {ListingRuns} from "./utils/ListingRuns.sol";

/// @notice What the days before leave in the pool must not cost a day its markets (N1) or keep deposits and the
///         withdrawal queue closed day after day (N2). Final review of M8s; Chainlink settlement spec §8, M7 spec §2.
contract ListingRoomTest is ListingRuns {
    /// @dev THU listed at $188.12.
    function _thu() internal returns (address[] memory) {
        return _listAt(THU, NVDA_PRICE);
    }

    function _settle(uint32 d, uint64 close) internal {
        vm.warp(close - 60);
        uint80 rid = _post(NVDA_PRICE);
        vm.warp(close + so.SETTLE_DELAY() + 1);
        vm.startPrank(bob); // anyone
        so.settleClose(address(nvda), d, rid);
        so.settleMarkets(address(nvda), d, 0, 7);
        vm.stopPrank();
    }

    function _buyOne(address m) internal {
        usdg.mint(alice, 10e6);
        vm.startPrank(alice);
        usdg.approve(m, type(uint256).max);
        LMSRMarket(m).buy(0, _scaled(1), type(uint256).max, type(uint64).max, address(0));
        vm.stopPrank();
    }

    function _sweep(address m) internal {
        fr.distribute(m);
        LMSRMarket(m).sweep();
    }

    /// One day fits under the reserve cap and two do not. Whoever lists as soon as one budget fits used to fix the day
    /// at one market, for good.
    function test_reserveCap_beforeTheSweeps_theDayStaysListable() public {
        vm.prank(timelock);
        hp.setLimits(MAX_BUDGET_BPS, _reserveBps(15), 25); // seven and a half budgets, and a day takes seven
        address[] memory mk = _thu();
        assertEq(hp.reserved(), _scaled(14_000));
        _settle(THU, THU_CLOSE);
        for (uint256 i; i < 7; ++i) {
            vm.expectRevert(IHousePool.ReserveCapExceeded.selector);
            _list(FRI);
            assertEq(factory.dayInfo(address(nvda), FRI).createdTs, 0, "not listed");
            assertFalse(factory.hasMarkets(FRI));
            assertFalse(factory.isMarket(factory.predictMarket(address(nvda), FRI, 0)));
            LMSRMarket(mk[i]).sweep();
        }
        address[] memory fri = _list(FRI);
        for (uint256 i; i < 7; ++i) {
            assertTrue(fri[i] != address(0), "all seven markets");
        }
    }

    /// FRI listed and traded before THU's last traded market is swept used to keep deposits and the queue closed, and
    /// again on every day after it.
    function test_tradedMarketUnswept_noListing_depositsReopenEveryDay() public {
        address[] memory mk = _thu();
        uint32[2] memory d = [THU, FRI];
        uint64[2] memory close = [THU_CLOSE, FRI_CLOSE];
        uint32[2] memory next = [FRI, MON];
        uint64[2] memory morning = [FRI_OPEN - 2 hours, MON_OPEN - 2 hours];
        usdg.mint(seeder, 1_000e6);
        vm.prank(seeder);
        usdg.approve(address(hp), type(uint256).max);
        for (uint256 i; i < 2; ++i) {
            _buyOne(mk[0]);
            _buyOne(mk[1]);
            _settle(d[i], close[i]);
            _sweep(mk[0]);
            vm.prank(seeder);
            vm.expectRevert(IHousePool.DepositsFrozen.selector);
            hp.deposit(_scaled(100), bob, 0);
            vm.expectRevert(MarketFactory.SweepsPending.selector);
            _list(next[i]);
            _sweep(mk[1]); // the last traded one: the window opens, five untraded markets are still live
            mk = _list(next[i]);
            _buyOne(mk[0]);
            vm.warp(morning[i]);
            vm.prank(seeder);
            hp.deposit(_scaled(100), bob, 0);
        }
    }

    /// An untraded market holds nothing up: the pool knows its value.
    function test_untradedMarketsUnswept_listingGoesAhead() public {
        _thu();
        _settle(THU, THU_CLOSE);
        assertEq(hp.tradedLiveMarkets(), 0);
        assertEq(_list(FRI).length, 7);
    }

    /// Trades on the new day do not hold back the listing of the other tokens for that day.
    function test_tradedMarketOfTheSameDay_theOtherTokensStillList() public {
        address tsla = _tsla();
        _buyOne(_thu()[0]);
        assertEq(hp.tradedLiveMarkets(), 1);
        vm.prank(lister);
        assertEq(factory.listDay(tsla, THU).length, 7);
    }

    function _tsla() internal returns (address tsla) {
        tsla = address(new MockStockToken(1e18));
        vm.prank(timelock);
        allowList.setAsset(tsla, _asset(true, BUDGET));
    }

    /// Nobody can settle a day without a usable round before SETTLE_WINDOW ends (18:00 ET), so its traded markets hold
    /// every listing until voidExpired, settleMarkets and the sweeps.
    function test_dayWaitingForVoidExpired_holdsListingsUntilItIsSwept() public {
        address[] memory mk = _thu();
        _buyOne(mk[0]);
        address tsla = _tsla();
        vm.warp(THU_CLOSE + so.SETTLE_WINDOW());
        _post(NVDA_PRICE);
        vm.prank(lister);
        vm.expectRevert(MarketFactory.SweepsPending.selector);
        factory.listDay(tsla, FRI); // another token, whose own day before was not listed
        vm.warp(THU_CLOSE + so.SETTLE_WINDOW() + 1);
        so.voidExpired(address(nvda), THU);
        assertEq(uint8(so.closeResult(address(nvda), THU).dayVoid), uint8(ISettlementOracle.VoidReason.NO_PRICE));
        so.settleMarkets(address(nvda), THU, 0, 7);
        vm.prank(lister);
        vm.expectRevert(MarketFactory.SweepsPending.selector);
        factory.listDay(tsla, FRI);
        LMSRMarket(mk[0]).sweep();
        vm.prank(lister);
        assertEq(factory.listDay(tsla, FRI).length, 7);
    }
}

/// @notice The same with markets of 4 USDG and a pool of 200: up to 17 markets are reserved at once.
contract ListingRoomSmallTest is ListingRoomTest {
    constructor() {
        (BUDGET, SEED, MAX_BUDGET_BPS) = (4e6, 200e6, 500);
    }
}
