// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {MarketFactory} from "../../src/MarketFactory.sol";

/// @notice Test access to the factory's listing checks: the reference guards and skip reason 6. Never
///         deployed; the placeholder addresses are never called by these two functions.
contract MarketFactoryHarness is MarketFactory {
    constructor()
        MarketFactory(Params(
                address(1),
                address(1),
                address(1),
                address(1),
                address(1),
                address(1),
                address(1),
                address(1),
                address(1)
            ))
    {}

    function referenceFromFeed(address feed, uint32 tick, int256 prevClose8)
        external
        view
        returns (int256 ref8, uint80 refRound)
    {
        return _referenceFromFeed(feed, tick, prevClose8);
    }

    function narrowBucket(int64[] memory e, uint16 band) external pure returns (bool) {
        return _narrowBucket(e, band);
    }
}
