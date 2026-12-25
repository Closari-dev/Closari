// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {IB20Stock, IOracleRegistry} from "../interfaces/external/IB20.sol";

/// @notice Answers for one B20 stock token what Closari's contracts ask of a stock token (IStockToken). It is the "token"
///         of Closari's markets, holds nothing and cannot change. Compare `token()` with Coinbase's published list: a
///         view says nothing about whose token it is.
/// @dev Nothing is caught: a read that fails reverts. A trade then stops, and a day waits for SettlementOracle.voidExpired.
///      Caught, a failure would have to become an answer, and whoever settles could cause one by sending too little gas.
contract StockView {
    /// @dev Part of the code, so two views have the same code hash exactly when the same hub made them.
    address public immutable HUB;
    /// @notice The stock token on Base.
    address public token;
    /// @notice Where the pause is read. Set for good: a listed day keeps the registry that it was listed with.
    IOracleRegistry public registry;

    constructor(address token_, IOracleRegistry registry_) {
        (HUB, token, registry) = (msg.sender, token_, registry_);
    }

    function uiMultiplier() external view returns (uint256) {
        return IB20Stock(token).uiMultiplier();
    }

    function newUIMultiplier() external view returns (uint256) {
        return IB20Stock(token).newUIMultiplier();
    }

    function effectiveAt() external view returns (uint256) {
        return IB20Stock(token).effectiveAt();
    }

    function oraclePaused() external view returns (bool paused) {
        (, paused) = registry.getOracleParams(token);
    }
}
