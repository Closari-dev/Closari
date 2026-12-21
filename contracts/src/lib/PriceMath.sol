// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {SafeCastLib} from "solady/utils/SafeCastLib.sol";

/// @notice Price unit conversions. This is the ONLY file allowed to do arithmetic with a stock-token multiplier (I11).
///         Chainlink answers are token terms already and never pass here (Chainlink settlement spec C18); the one
///         conversion left restates a previous close under today's multiplier for the listing reference.
library PriceMath {
    error ZeroMultiplier();

    /// @notice A token-terms price observed under `multiplierThen`, restated under `multiplierNow`.
    function rescale(int256 price8, uint256 multiplierNow, uint256 multiplierThen) internal pure returns (int256) {
        if (multiplierThen == 0) revert ZeroMultiplier();
        return price8 * SafeCastLib.toInt256(multiplierNow) / SafeCastLib.toInt256(multiplierThen);
    }
}
