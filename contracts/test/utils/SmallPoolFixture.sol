// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {LMSRMarket} from "../../src/LMSRMarket.sol";
import {IStockTokenAllowList} from "../../src/interfaces/IStockTokenAllowList.sol";
import {MockStockToken} from "../mocks/MockStockToken.sol";
import {PoolFixture} from "./PoolFixture.sol";

/// @notice The launch as it is configured (settlement spec C42): a pool of 100 USDG, NVDA, TSLA and PLTR with one market
///         each on the price at listing, 3 USDG a market, bounties of cents, with the real contracts.
abstract contract SmallPoolFixture is PoolFixture {
    MockStockToken internal tsla;
    MockStockToken internal pltr;

    constructor() {
        (BUDGET, SEED, MAX_BUDGET_BPS) = (3e6, 100e6, 500);
    }

    function setUp() public override {
        super.setUp();
        tsla = new MockStockToken(1e18);
        pltr = new MockStockToken(1e18);
        IStockTokenAllowList.Asset memory a = _asset(true, BUDGET);
        vm.startPrank(timelock);
        factory.setTemplate(new int16[](1), new int16[](0)); // one strike at the price
        factory.setFees(25, 250);
        factory.setListingBounty(10_000);
        so.setBounties(20_000, 10_000);
        hp.setLimits(500, 2_000, 25);
        a.volBps = 380;
        allowList.setAsset(address(tsla), a);
        a.volBps = 410;
        allowList.setAsset(address(pltr), a);
        vm.stopPrank();
        usdg.mint(address(this), 5e6);
        usdg.approve(address(fr), 5e6);
        fr.fundBounty(5e6);
    }

    function _tokens() internal view returns (address[3] memory) {
        return [address(nvda), address(tsla), address(pltr)];
    }

    /// @dev All three stocks for `dayId`, from the feed's last round.
    function _listThree(uint32 dayId) internal returns (address[] memory mk) {
        mk = new address[](3);
        for (uint256 i; i < 3; ++i) {
            vm.prank(lister);
            address[] memory one = factory.listDay(_tokens()[i], dayId);
            assertEq(one.length, 1, "one market a stock");
            mk[i] = one[0];
        }
        _fund(mk);
    }

    function _friday() internal returns (address[] memory) {
        vm.warp(FRI_OPEN - 3 hours);
        _post(NVDA_PRICE);
        return _listThree(FRI);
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

    function _settleThree(int256 close8) internal {
        uint80 rid = _roundAt(close8, FC - 60);
        vm.warp(FS);
        for (uint256 i; i < 3; ++i) {
            vm.startPrank(keeper);
            so.settleClose(_tokens()[i], FRI, rid);
            so.settleMarkets(_tokens()[i], FRI, 0, 1);
            vm.stopPrank();
        }
    }

    function _sweepThree(address[] memory mk) internal {
        for (uint256 i; i < 3; ++i) {
            fr.distribute(mk[i]);
            LMSRMarket(mk[i]).sweep();
        }
    }
}
