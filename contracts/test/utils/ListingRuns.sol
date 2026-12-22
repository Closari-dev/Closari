// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {LMSRMarket} from "../../src/LMSRMarket.sol";
import {ILMSRMarket} from "../../src/interfaces/ILMSRMarket.sol";
import {PoolFixture} from "./PoolFixture.sol";

/// @notice The steps the listing-reference tests share, with the real pool, router, markets and oracle: one trader who
///         buys the same side of every market, and a day settled, claimed and swept.
abstract contract ListingRuns is PoolFixture {
    /// @dev Buys the highest bucket (`up`: YES, the range's top) or the lowest one (NO, the range's bottom) of every
    ///      market in steps of b, six times or until the market refuses. Answers the edges.
    function _buyAll(address[] memory mk, bool up) internal returns (int64[][] memory edges) {
        edges = new int64[][](mk.length);
        vm.startPrank(alice);
        for (uint256 i; i < mk.length; ++i) {
            LMSRMarket m = LMSRMarket(mk[i]);
            ILMSRMarket.Config memory c = m.config();
            edges[i] = c.edges;
            usdg.approve(mk[i], type(uint256).max);
            for (uint256 k; k < 6; ++k) {
                try m.buy(up ? c.n - 1 : 0, c.bWad / 1e12, type(uint256).max, type(uint64).max, address(0)) {}
                catch {
                    break;
                }
            }
        }
        vm.stopPrank();
    }

    /// @dev A round at `price` one minute before the bell, the day settled as soon as settlement opens, the trader's
    ///      claims, the fees and the sweeps.
    function _finish(address[] memory mk, uint32 d, uint64 close, int256 price) internal {
        vm.warp(close - 60);
        uint80 rid = _post(price);
        vm.warp(close + so.SETTLE_DELAY() + 1);
        so.settleClose(address(nvda), d, rid);
        so.settleMarkets(address(nvda), d, 0, mk.length);
        for (uint256 i; i < mk.length; ++i) {
            LMSRMarket m = LMSRMarket(mk[i]);
            m.claim(alice);
            if (m.state() == ILMSRMarket.State.Resolved) fr.distribute(mk[i]);
            m.sweep();
        }
    }
}
