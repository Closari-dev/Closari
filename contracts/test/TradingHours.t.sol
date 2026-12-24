// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {LMSRMarket} from "../src/LMSRMarket.sol";
import {ILMSRMarket} from "../src/interfaces/ILMSRMarket.sol";
import {IMarketFactory} from "../src/interfaces/IMarketFactory.sol";
import {ISettlementOracle} from "../src/interfaces/ISettlementOracle.sol";
import {PoolFixture} from "./utils/PoolFixture.sol";

/// @notice Trading ends when the session opens (M9 H1, H2), with the real pool, router, markets and oracle: what a day
///         listed at the last moment still has, and what can and cannot happen between the open and the result.
contract TradingHoursTest is PoolFixture {
    function _buy(LMSRMarket m, address who, uint8 k, uint256 sh) internal {
        vm.prank(who);
        m.buy(k, sh, type(uint256).max, type(uint64).max, address(0));
    }

    /// @dev FRI listed in the last second that lists, funded.
    function _lastListing() internal returns (address[] memory) {
        vm.warp(FRI_OPEN - 3_601);
        return _fund(_listAt(FRI, NVDA_PRICE));
    }

    function test_lastListing_hasAFullRampAndAFullVoidAverage() public {
        LMSRMarket m = LMSRMarket(_lastListing()[0]);
        ILMSRMarket.Config memory c = m.config();
        (uint64[2] memory ts,) = m.checkpoints();
        assertEq(c.haltTs - ts[0], 3_600, "60 minutes of void average");
        assertGt(ts[0], c.createdTs, "all of them after the listing");
        (uint256 g, uint256 f) = m.quoteBuy(1, _scaled(10), alice);
        assertEq(f, (g * 50 + 9_999) / 10_000, "the ramp has not started");
        vm.warp(FRI_OPEN - 1_800);
        (g, f) = m.quoteBuy(1, _scaled(10), alice);
        assertEq(f, (g * 50 + 9_999) / 10_000, "9:00 ET: its start");
        vm.warp(FRI_OPEN - 900);
        (g, f) = m.quoteBuy(1, _scaled(10), alice);
        assertEq(f, (g * 175 + 9_999) / 10_000, "9:15 ET: half of it");
    }

    function test_openToResult_noTradeNoGuardianVoid_settlesAtTheBell() public {
        address[] memory mk = _lastListing();
        LMSRMarket m = LMSRMarket(mk[0]);
        _buy(m, alice, 1, _scaled(20));
        uint64[3] memory at = [FRI_OPEN, FRI_OPEN + 3 hours, FC + 300];
        for (uint256 i; i < 3; ++i) {
            vm.warp(at[i]);
            vm.prank(bob);
            vm.expectRevert(ILMSRMarket.Halted.selector);
            m.buy(1, _scaled(1), type(uint256).max, type(uint64).max, address(0));
            vm.prank(alice);
            vm.expectRevert(ILMSRMarket.Halted.selector);
            m.sell(1, _scaled(1), 0, type(uint64).max, address(0));
            vm.prank(guardian);
            vm.expectRevert(abi.encodeWithSelector(IMarketFactory.PastHalt.selector, mk[0]));
            factory.guardianVoid(mk[0], keccak256("closure"));
        }
        _closeAndSettleFri(NVDA_PRICE);
        assertEq(uint8(m.state()), uint8(ILMSRMarket.State.Resolved));
        assertEq(m.claim(alice), _scaled(20));
    }

    /// The exchange stops during the session, after the halt: the guardian cannot void any more. If the issuer pauses
    /// the token's oracle the day voids, at the averages of the hour before the open.
    function test_closureDuringTheSession_issuerPause_voidsAtTheAverageBeforeTheOpen() public {
        address[] memory mk = _lastListing();
        LMSRMarket m = LMSRMarket(mk[0]);
        vm.warp(FRI_OPEN - 1_800);
        _buy(m, alice, 1, _scaled(100));
        uint256[] memory c1 = m.cumulativeAt(uint64(block.timestamp));
        uint256[] memory p = m.prices();
        (, uint256[][2] memory cp) = m.checkpoints();
        nvda.setOraclePaused(true);
        _closeAt(NVDA_PRICE);
        assertEq(uint8(_close().dayVoid), uint8(ISettlementOracle.VoidReason.ORACLE_PAUSED));
        so.settleMarkets(address(nvda), FRI, 0, 7);
        (,, uint256[] memory v) = m.finalInfo();
        assertEq(v[0], (c1[0] + p[0] * 1_800 - cp[0][0]) / 3_600, "8:30 to 9:30 ET");
        assertGt(v[1], v[0], "the push held for half of it");
    }

    /// Without a pause the last round written by the bell settles the day, however long before the bell it was written.
    /// Nobody traded on the closure: trading had ended.
    function test_closureDuringTheSession_noPause_settlesOnTheLastRound() public {
        address[] memory mk = _lastListing();
        LMSRMarket m = LMSRMarket(mk[0]);
        _buy(m, alice, 1, _scaled(20));
        uint80 last = _roundAt(NVDA_PRICE, FRI_OPEN + 1 hours);
        vm.warp(FS);
        _settle(last);
        so.settleMarkets(address(nvda), FRI, 0, 7);
        assertEq(uint8(m.state()), uint8(ILMSRMarket.State.Resolved));
        assertEq(m.claim(alice), _scaled(20));
    }
}

/// @notice The same with markets of 4 USDG and a pool of 100.
contract TradingHoursSmallTest is TradingHoursTest {
    constructor() {
        (BUDGET, SEED, MAX_BUDGET_BPS) = (4e6, 100e6, 500);
    }
}
