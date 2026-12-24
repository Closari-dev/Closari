// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {LMSRMarket} from "../src/LMSRMarket.sol";
import {ILMSRMarket} from "../src/interfaces/ILMSRMarket.sol";
import {IMarketFactory} from "../src/interfaces/IMarketFactory.sol";
import {SettlementFixture} from "./utils/SettlementFixture.sol";

/// @notice One day end to end with the real factory, markets and oracle; then the next day lists from the feed's
///         latest round, within the bound that day's close sets (Chainlink settlement spec §8, C15).
contract SettlementE2ETest is SettlementFixture {
    function test_listTradeCloseSettleClaimSweep_thenNextDayLists() public {
        address[] memory mk = _listAndFund();
        assertEq(mk.length, 7);
        LMSRMarket above = LMSRMarket(mk[3]); // +150 bps strike, 191.00
        LMSRMarket range = LMSRMarket(mk[6]); // three buckets around ±1.5%
        vm.prank(alice);
        above.buy(1, _scaled(50), type(uint256).max, type(uint64).max, address(0));
        vm.prank(bob);
        above.buy(0, _scaled(20), type(uint256).max, type(uint64).max, address(0));
        vm.prank(alice);
        range.buy(2, _scaled(10), type(uint256).max, type(uint64).max, address(0));

        int64 s = above.config().edges[0] + 150_000_000; // $1.50 above the strike: outside every tie band
        _closeAt(s);
        so.settleMarkets(address(nvda), FRI, 0, mk.length);

        uint256 swept;
        for (uint256 i; i < mk.length; ++i) {
            if (mk[i] == address(0)) continue;
            assertTrue(LMSRMarket(mk[i]).state() != ILMSRMarket.State.Trading);
            LMSRMarket(mk[i]).sweep();
            ++swept;
        }
        assertEq(pool.sweepCalls(), swept);
        assertEq(above.claim(alice), _scaled(50));
        assertEq(above.claim(bob), 0);
        assertEq(range.claim(alice), _scaled(10));

        vm.warp(MON_OPEN - 3 hours);
        uint80 rid = _post(s + 1);
        vm.prank(lister);
        factory.listDay(address(nvda), MON);
        IMarketFactory.DayInfo memory mon = factory.dayInfo(address(nvda), MON);
        assertEq(mon.refPrice8, s + 1, "the latest round, not the close");
        assertEq(mon.refRoundId, rid);
    }
}

/// @notice The same with markets of 4 USDG.
contract SettlementE2ESmallTest is SettlementE2ETest {
    constructor() {
        BUDGET = 4e6;
    }
}
