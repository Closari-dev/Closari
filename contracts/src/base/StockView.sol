// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {IB20Stock, IOracleRegistry} from "../interfaces/external/IB20.sol";

interface IViewOf {
    function viewOf(address token, address registry) external view returns (address);
}

/// @notice Answers for one B20 stock token what Closari's contracts ask of a stock token (IStockToken). It is the "token"
///         of Closari's markets, holds nothing and cannot change. It answers only if its hub names it as the view of its
///         token and registry.
/// @dev Nothing is caught: a read that fails reverts. A trade then stops, and a day waits for SettlementOracle.voidExpired.
///      Caught, a failure would have to become an answer, and whoever settles could cause one by sending too little gas.
contract StockView {
    /// @notice The hub does not know this view: somebody else made it, or it is the hub's own one without a token.
    error NotFromHub();

    /// @dev Part of the code, which makes the code hash that of this hub's views. It does NOT prove that the hub made a
    ///      contract with this code: any constructor can return a copy of it over a storage of its own choice. The token and
    ///      the registry are in the storage. So every read asks the hub, and a copy, which runs this same code, does too.
    address public immutable HUB;
    /// @notice The stock token on Base. Of a forged view this may be a genuine one: compare the view's own address with
    ///         `StockViews.viewOf(token, registry)`.
    address public token;
    /// @notice Where the pause is read. Set for good: a listed day keeps the registry that it was listed with.
    IOracleRegistry public registry;

    constructor(address token_, IOracleRegistry registry_) {
        (HUB, token, registry) = (msg.sender, token_, registry_);
    }

    function uiMultiplier() external view returns (uint256) {
        (address t,) = _known();
        return IB20Stock(t).uiMultiplier();
    }

    function newUIMultiplier() external view returns (uint256) {
        (address t,) = _known();
        return IB20Stock(t).newUIMultiplier();
    }

    function effectiveAt() external view returns (uint256) {
        (address t,) = _known();
        return IB20Stock(t).effectiveAt();
    }

    function oraclePaused() external view returns (bool paused) {
        (address t, IOracleRegistry r) = _known();
        (, paused) = r.getOracleParams(t);
    }

    /// @dev The token and the registry, if the hub made this view for them.
    function _known() internal view returns (address t, IOracleRegistry r) {
        (t, r) = (token, registry);
        if (IViewOf(HUB).viewOf(t, address(r)) != address(this)) revert NotFromHub();
    }
}
