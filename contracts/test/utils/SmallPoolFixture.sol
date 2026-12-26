// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {LMSRMarket} from "../../src/LMSRMarket.sol";
import {IStockTokenAllowList} from "../../src/interfaces/IStockTokenAllowList.sol";
import {MockStockToken} from "../mocks/MockStockToken.sol";
import {PoolFixture} from "./PoolFixture.sol";

/// @notice The launch as it is configured (settlement spec C42, C46): a pool of 100 USDG, six stocks with one market each on
///         the price at listing, 2 USDG a market, bounties of cents, with the real contracts.
abstract contract SmallPoolFixture is PoolFixture {
    uint256 internal constant STOCKS = 6;
    /// @dev Those of the launch stocks in config/assets.8453.json, in its order.
    uint16[6] internal volBps;
    uint32[6] internal ticks;
    address[6] internal stocks;
    MockStockToken internal tsla;

    constructor() {
        (BUDGET, SEED, MAX_BUDGET_BPS) = (2e6, 100e6, 500);
    }

    function setUp() public override {
        super.setUp();
        string memory cfg = vm.readFile("config/assets.8453.json");
        string[] memory tickers = vm.parseJsonStringArray(cfg, ".tickers");
        assertEq(tickers.length, STOCKS, "the launch has another number of stocks: read these suites again");
        for (uint256 i; i < STOCKS; ++i) {
            volBps[i] = uint16(vm.parseJsonUint(cfg, string.concat(".volBps.", tickers[i])));
            ticks[i] = uint32(vm.parseJsonUint(cfg, string.concat(".tickPrice8.", tickers[i])));
        }
        stocks[0] = address(nvda);
        for (uint256 i = 1; i < STOCKS; ++i) {
            stocks[i] = address(new MockStockToken(1e18));
        }
        tsla = MockStockToken(stocks[1]);
        IStockTokenAllowList.Asset memory a = _asset(true, BUDGET);
        vm.startPrank(timelock);
        factory.setTemplate(new int16[](1), new int16[](0)); // one strike at the price
        factory.setFees(25, 250);
        factory.setListingBounty(10_000);
        so.setBounties(20_000, 10_000);
        hp.setLimits(500, 2_000, 25);
        for (uint256 i = 1; i < STOCKS; ++i) {
            (a.volBps, a.tickPrice8) = (volBps[i], ticks[i]);
            allowList.setAsset(stocks[i], a);
        }
        vm.stopPrank();
        usdg.mint(address(this), 5e6);
        usdg.approve(address(fr), 5e6);
        fr.fundBounty(5e6);
    }

    /// @dev All six stocks for `dayId`, from the feed's last round.
    function _listAll(uint32 dayId) internal returns (address[] memory mk) {
        mk = new address[](STOCKS);
        for (uint256 i; i < STOCKS; ++i) {
            vm.prank(lister);
            address[] memory one = factory.listDay(stocks[i], dayId);
            assertEq(one.length, 1, "one market a stock");
            mk[i] = one[0];
        }
        _fund(mk);
    }

    function _friday() internal returns (address[] memory) {
        vm.warp(FRI_OPEN - 3 hours);
        _post(NVDA_PRICE);
        return _listAll(FRI);
    }

    function _buy(address m, address who, uint8 k, uint256 sh) internal returns (uint256) {
        vm.prank(who);
        return LMSRMarket(m).buy(k, sh, type(uint256).max, type(uint64).max, address(0));
    }

    /// @dev Buys outcome k in small steps until its price reaches `target`; answers what it cost.
    function _pushTo(address m, address who, uint8 k, uint256 target) internal returns (uint256 paid) {
        uint256 step = LMSRMarket(m).config().bWad / 1e12 / 50;
        while (LMSRMarket(m).prices()[k] < target) {
            paid += _buy(m, who, k, step);
        }
    }

    function _settleAll(int256 close8) internal {
        uint80 rid = _roundAt(close8, FC - 60);
        vm.warp(FS);
        for (uint256 i; i < STOCKS; ++i) {
            vm.startPrank(keeper);
            so.settleClose(stocks[i], FRI, rid);
            so.settleMarkets(stocks[i], FRI, 0, 1);
            vm.stopPrank();
        }
    }

    function _sweepAll(address[] memory mk) internal {
        for (uint256 i; i < STOCKS; ++i) {
            fr.distribute(mk[i]);
            LMSRMarket(mk[i]).sweep();
        }
    }
}
