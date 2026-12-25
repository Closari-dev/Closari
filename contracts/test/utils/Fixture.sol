// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {ExchangeCalendar} from "../../src/ExchangeCalendar.sol";
import {MarketFactory} from "../../src/MarketFactory.sol";
import {StockTokenAllowList} from "../../src/StockTokenAllowList.sol";
import {IExchangeCalendar} from "../../src/interfaces/IExchangeCalendar.sol";
import {ISettlementOracle} from "../../src/interfaces/ISettlementOracle.sol";
import {IStockTokenAllowList} from "../../src/interfaces/IStockTokenAllowList.sol";
import {MockBeacon} from "../mocks/MockBeacon.sol";
import {MockFeeRouter} from "../mocks/MockFeeRouter.sol";
import {MockHousePool} from "../mocks/MockHousePool.sol";
import {MockMarket} from "../mocks/MockMarket.sol";
import {MockProxy} from "../mocks/MockProxy.sol";
import {MockSettlementOracle} from "../mocks/MockSettlementOracle.sol";
import {MockStockToken} from "../mocks/MockStockToken.sol";
import {Test} from "forge-std/Test.sol";

abstract contract Fixture is Test {
    // ET trading days (dayId = days since 1970-01-01), EST (UTC−5). Computed with Intl on 2026-11-21.
    uint32 internal constant THU = 20776; // 2026-11-19
    uint32 internal constant FRI = 20777; // 2026-11-20
    uint32 internal constant SAT = 20778;
    uint32 internal constant MON = 20780; // 2026-11-23
    uint32 internal constant TUE = 20781;
    uint64 internal constant THU_OPEN = 1_795_098_600;
    uint64 internal constant THU_CLOSE = 1_795_122_000;
    uint64 internal constant FRI_OPEN = 1_795_185_000;
    uint64 internal constant FRI_CLOSE = 1_795_208_400;
    uint64 internal constant MON_OPEN = 1_795_444_200;
    uint64 internal constant MON_CLOSE = 1_795_467_600;
    uint64 internal constant TUE_OPEN = 1_795_530_600;
    uint64 internal constant TUE_CLOSE = 1_795_554_000;

    /// @dev The budget of a market. A small-market suite sets another one in its constructor.
    uint96 internal BUDGET = 2_000e6;
    uint32 internal constant TICK = 50_000_000;
    uint16 internal constant BAND = 50; // the launch tie band (C12)
    int64 internal constant NVDA_PRICE = 18_812_000_000; // $188.12 (Overview example 1)

    address internal timelock = makeAddr("timelock");
    address internal guardian = makeAddr("guardian");
    address internal lister = makeAddr("lister");
    address internal staking = makeAddr("staking");

    MockBeacon internal beacon;
    MockStockToken internal nvda;
    MockProxy internal feed;
    MockHousePool internal pool;
    MockSettlementOracle internal oracle;
    MockFeeRouter internal router;
    MockMarket internal marketImpl;
    ExchangeCalendar internal calendar;
    StockTokenAllowList internal allowList;
    MarketFactory internal factory;
    address internal oracleAddr;
    address internal poolAddr;
    address internal routerAddr;

    /// @dev `n` whole USDG or shares in a suite with 2,000 USDG a market, scaled to `BUDGET`.
    function _scaled(uint256 n) internal view returns (uint256) {
        return n * BUDGET / 2_000;
    }

    function setUp() public virtual {
        vm.warp(THU_OPEN - 3 hours);
        (beacon, nvda) = _stock();
        feed = new MockProxy(8, "RHNVDA / USD");
        feed.push(NVDA_PRICE, block.timestamp); // setAsset needs a live answer (C16): phase 1, round 1
        marketImpl = MockMarket(_impl());
        _deployCore();
        _seedCalendar();
        _setNvda(true, BUDGET);
    }

    /// @dev The beacon and the stock token. The Base suites answer with their hub and a view of a B20 token.
    function _stock() internal virtual returns (MockBeacon, MockStockToken) {
        return (new MockBeacon(makeAddr("implementation")), new MockStockToken(1e18));
    }

    /// @dev The market implementation the factory clones. M1 tests keep the mock; integration tests override it.
    function _impl() internal virtual returns (address) {
        return address(new MockMarket());
    }

    /// @dev Deploys exactly ONE contract (the factory address prediction counts on it). M1/M2 tests keep the mock.
    function _deployOracle(address) internal virtual returns (address) {
        oracle = new MockSettlementOracle();
        return address(oracle);
    }

    /// @dev Deploys exactly TWO contracts, the pool and then the router (the oracle and factory predictions count on
    ///      it). M1–M3 tests keep the mocks; the M7 PoolFixture deploys the real HousePool and FeeRouter, which take
    ///      the predicted factory (both) and the predicted oracle (the router).
    function _deployPoolAndRouter(address, address) internal virtual returns (address pool_, address router_) {
        pool = new MockHousePool();
        router = new MockFeeRouter();
        return (address(pool), address(router));
    }

    /// @dev Calendar, allow-list, pool, router, oracle, factory (M7 spec §8). The calendar, pool, router and oracle
    ///      need the factory address and the factory needs theirs: predict by nonce and assert.
    function _deployCore() internal {
        uint256 n = vm.getNonce(address(this));
        address predictedOracle = vm.computeCreateAddress(address(this), n + 4);
        address predicted = vm.computeCreateAddress(address(this), n + 5);
        calendar = new ExchangeCalendar(timelock, predicted);
        allowList = new StockTokenAllowList(address(beacon), address(nvda).codehash, timelock);
        (poolAddr, routerAddr) = _deployPoolAndRouter(predicted, predictedOracle);
        require(poolAddr == vm.computeCreateAddress(address(this), n + 2), "pool address prediction");
        require(routerAddr == vm.computeCreateAddress(address(this), n + 3), "router address prediction");
        oracleAddr = _deployOracle(predicted);
        require(oracleAddr == predictedOracle, "oracle address prediction");
        factory = new MarketFactory(
            MarketFactory.Params({
                calendar: address(calendar),
                allowList: address(allowList),
                pool: poolAddr,
                oracle: oracleAddr,
                router: routerAddr,
                staking: staking,
                marketImpl: address(marketImpl),
                timelock: timelock,
                guardian: guardian
            })
        );
        require(address(factory) == predicted, "factory address prediction");
    }

    function _seedCalendar() internal {
        uint32[] memory d = new uint32[](4);
        IExchangeCalendar.Session[] memory s = new IExchangeCalendar.Session[](4);
        (d[0], s[0]) = (THU, IExchangeCalendar.Session(THU_OPEN, THU_CLOSE));
        (d[1], s[1]) = (FRI, IExchangeCalendar.Session(FRI_OPEN, FRI_CLOSE));
        (d[2], s[2]) = (MON, IExchangeCalendar.Session(MON_OPEN, MON_CLOSE));
        (d[3], s[3]) = (TUE, IExchangeCalendar.Session(TUE_OPEN, TUE_CLOSE));
        vm.prank(timelock);
        calendar.setSessions(d, s);
    }

    function _asset(bool listed, uint96 budget) internal view returns (IStockTokenAllowList.Asset memory) {
        return IStockTokenAllowList.Asset({
            clFeed: address(feed),
            tickPrice8: TICK,
            tieBandBps: BAND,
            volBps: 300,
            budgetAbove: budget,
            budgetRange: budget,
            listed: listed
        });
    }

    function _setNvda(bool listed, uint96 budget) internal {
        vm.prank(timelock);
        allowList.setAsset(address(nvda), _asset(listed, budget));
    }

    /// @dev The next round of the feed's current phase, written now: what a listing reads.
    function _post(int256 price8) internal returns (uint80) {
        return feed.push(price8, block.timestamp);
    }

    function _list(uint32 dayId) internal returns (address[] memory) {
        vm.prank(lister);
        return factory.listDay(address(nvda), dayId);
    }

    /// @dev A listing at `price8`.
    function _listAt(uint32 dayId, int256 price8) internal returns (address[] memory) {
        _post(price8);
        return _list(dayId);
    }

    function _listFri() internal returns (address[] memory) {
        vm.warp(FRI_OPEN - 3 hours);
        return _listAt(FRI, NVDA_PRICE);
    }

    /// @dev THU listed and final at `close8` (mock oracle), then the clock at FRI_OPEN − 3 h: THU's close bounds FRI's
    ///      reference (spec §8).
    function _thuClosedAt(int64 close8) internal {
        vm.warp(THU_OPEN - 3 hours);
        _listAt(THU, NVDA_PRICE);
        _finalClose(THU, close8, ISettlementOracle.VoidReason.NONE);
        vm.warp(FRI_OPEN - 3 hours);
    }

    function _finalClose(uint32 dayId, int64 price8, ISettlementOracle.VoidReason v) internal {
        oracle.setCloseResult(
            address(nvda),
            dayId,
            ISettlementOracle.CloseResult({price8: price8, roundId: 0, updatedAt: 0, final_: true, dayVoid: v})
        );
    }
}
