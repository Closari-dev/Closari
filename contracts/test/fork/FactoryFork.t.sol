// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {ExchangeCalendar} from "../../src/ExchangeCalendar.sol";
import {MarketFactory} from "../../src/MarketFactory.sol";
import {StockTokenAllowList} from "../../src/StockTokenAllowList.sol";
import {StockViews} from "../../src/base/StockViews.sol";
import {IExchangeCalendar} from "../../src/interfaces/IExchangeCalendar.sol";
import {IMarketFactory} from "../../src/interfaces/IMarketFactory.sol";
import {IStockTokenAllowList} from "../../src/interfaces/IStockTokenAllowList.sol";
import {Constants} from "../../src/lib/Constants.sol";
import {MockFeeRouter} from "../mocks/MockFeeRouter.sol";
import {MockHousePool} from "../mocks/MockHousePool.sol";
import {MockMarket} from "../mocks/MockMarket.sol";
import {MockSettlementOracle} from "../mocks/MockSettlementOracle.sol";
import {BaseFork} from "../utils/BaseFork.sol";
import {AggregatorV3Interface} from "@chainlink/AggregatorV3Interface.sol";

/// @notice Base: a listing whose reference is the real NVDA proxy's latest round (Chainlink settlement spec §8 and §9 "Fork
///         tests"), with the real oracle registry. Mocks for the B20 token (BaseFork), pool, router, oracle and market.
contract FactoryForkTest is BaseFork {
    address internal timelock = makeAddr("timelock");
    address internal guardian = makeAddr("guardian");
    StockViews internal hub;

    function setUp() public {
        _selectFork();
    }

    /// @dev Calendar, allow-list, pool, router, oracle, factory at consecutive nonces, as the fixtures do.
    function _deploy() internal returns (MarketFactory f, StockTokenAllowList list, ExchangeCalendar cal) {
        hub = _hub(timelock);
        bytes32 viewCode = hub.VIEW_CODEHASH();
        address impl = address(new MockMarket());
        uint256 n = vm.getNonce(address(this));
        address predicted = vm.computeCreateAddress(address(this), n + 5);
        cal = new ExchangeCalendar(timelock, predicted);
        list = new StockTokenAllowList(address(hub), viewCode, timelock);
        address pool = address(new MockHousePool());
        address router = address(new MockFeeRouter());
        address oracle = address(new MockSettlementOracle());
        f = new MarketFactory(
            MarketFactory.Params({
                calendar: address(cal),
                allowList: address(list),
                pool: pool,
                oracle: oracle,
                router: router,
                staking: makeAddr("staking"),
                marketImpl: impl,
                timelock: timelock,
                guardian: guardian
            })
        );
        require(address(f) == predicted, "factory address prediction");
    }

    /// @dev The clock stands a minute after the latest round, so that this lists at weekends and on holidays as well.
    function test_listing_againstTheRealNvdaProxy() public onlyFork {
        address feed = _feed("NVDA");
        (uint80 rid, int256 answer,, uint256 updatedAt,) = AggregatorV3Interface(feed).latestRoundData();
        vm.warp(updatedAt + 60);
        (MarketFactory f, StockTokenAllowList list, ExchangeCalendar cal) = _deploy();
        (, address token) = _mockStock(hub, "NVDA");
        uint32 dayId = _sessionAndAsset(cal, list, token, feed);
        address[] memory markets = f.listDay(token, dayId);
        assertEq(markets.length, 7);
        _assertReference(f.dayInfo(token, dayId), feed, rid, answer);
    }

    /// @dev The feeds rest at weekends: then a listing waits.
    function test_listing_waitsForAFreshRound() public onlyFork {
        address feed = _feed("NVDA");
        (,,, uint256 updatedAt,) = AggregatorV3Interface(feed).latestRoundData();
        vm.warp(updatedAt + Constants.CL_STALE_MAX + 1);
        (MarketFactory f, StockTokenAllowList list, ExchangeCalendar cal) = _deploy();
        (, address token) = _mockStock(hub, "NVDA");
        uint32 dayId = _sessionAndAsset(cal, list, token, feed);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.ReferenceStale.selector, updatedAt));
        f.listDay(token, dayId);
    }

    /// @dev Tomorrow (UTC) as a full session closing at 20:00 UTC, so the listing is never too late; NVDA listed with
    ///      the launch values.
    function _sessionAndAsset(ExchangeCalendar cal, StockTokenAllowList list, address token, address feed)
        internal
        returns (uint32 dayId)
    {
        dayId = uint32(block.timestamp / 1 days) + 1;
        uint64 closeTs = uint64(dayId) * 1 days + 72_000;
        uint32[] memory d = new uint32[](1);
        IExchangeCalendar.Session[] memory s = new IExchangeCalendar.Session[](1);
        (d[0], s[0]) = (dayId, IExchangeCalendar.Session(closeTs - 23_400, closeTs));
        vm.prank(timelock);
        cal.setSessions(d, s);
        vm.prank(timelock);
        list.setAsset(
            token,
            IStockTokenAllowList.Asset({
                clFeed: feed,
                tickPrice8: _tick("NVDA"),
                tieBandBps: 50,
                volBps: 300,
                budgetAbove: 2_000e6,
                budgetRange: 2_000e6,
                listed: true
            })
        );
    }

    function _assertReference(IMarketFactory.DayInfo memory info, address feed, uint80 rid, int256 answer)
        internal
        pure
    {
        assertEq(info.refRoundId, rid, "the proxy's latest round");
        assertEq(info.refPrice8, answer, "token terms, never multiplied");
        assertEq(info.clFeed, feed);
        assertEq(info.tieBandBps, 50);
    }
}
