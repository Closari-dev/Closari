// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {IB20Factory, IOracleRegistry} from "../interfaces/external/IB20.sol";
import {StockView} from "./StockView.sol";

/// @notice Makes the views, one per token and registry, each at an address that follows from both. StockTokenAllowList has
///         it as its beacon and VIEW_CODEHASH as its code hash.
///
///         WHAT THIS DOES NOT PROVE.
///         1. `StockTokenAllowList.isGenuine` says only: the code of this hub's views. Anybody can put that code over a
///            storage of their own, with the real token and another registry. `viewOf` is the proof that a view is ours.
///            Every read of a view asks for it, so a forged one cannot be listed, traded or settled. `setAsset` reads
///            nothing of a view and takes a forged one: whoever signs it compares the address with `viewOf` before.
///         2. No query proves that a token is Coinbase's. Anybody can make a B20 token with the same name, symbol and code
///            hash, even with Coinbase's account as its admin, and `create` takes it. Only the allow-list makes a token
///            one that Closari trades: the timelock enters it, after people have compared the token that they gave to
///            `viewOf` with Coinbase's published address.
contract StockViews {
    error NotTimelock();
    /// @notice There is no finished B20 token at this address.
    error NotAB20(address token);
    error RegistryWithoutCode(address registry);

    event RegistrySet(address indexed registry);
    event ViewCreated(address indexed token, address indexed registry, address view_);

    /// @dev Not checked for code, because the real one has none. The launch check asks it about the launch tokens on the
    ///      chain, and `create` reverts with a wrong one.
    IB20Factory public immutable FACTORY;
    address public immutable timelock;
    /// @notice The code hash of every view of this hub, read from a first one that has no token. No precompile is called for
    ///         it, so a deploy can be simulated by tools that do not know Base's.
    bytes32 public immutable VIEW_CODEHASH;

    /// @notice The registry of the views that are made from now on.
    IOracleRegistry public registry;
    mapping(address token => mapping(address registry => address view_)) public viewOf;

    constructor(IB20Factory factory, IOracleRegistry registry_, address timelock_) {
        (FACTORY, timelock) = (factory, timelock_);
        _setRegistry(registry_);
        VIEW_CODEHASH = address(new StockView(address(0), registry_)).codehash;
    }

    /// @notice For the day when Coinbase moves to another registry. Existing views, and the days listed with them, keep
    ///         theirs. A stock gets a new view, which the timelock then enters in the allow-list.
    function setRegistry(IOracleRegistry registry_) external {
        if (msg.sender != timelock) revert NotTimelock();
        _setRegistry(registry_);
    }

    /// @notice Anybody. Answers the view of `token` for the registry in force, and makes it if there is none.
    function create(address token) external returns (address view_) {
        IOracleRegistry reg = registry;
        view_ = viewOf[token][address(reg)];
        if (view_ != address(0)) return view_;
        if (!FACTORY.isB20Initialized(token)) revert NotAB20(token);
        StockView made = new StockView{salt: 0}(token, reg);
        view_ = address(made);
        viewOf[token][address(reg)] = view_;
        // Both sources have to answer now, not at the opening listing. The view asks `viewOf`, which is why it comes before.
        made.uiMultiplier();
        made.oraclePaused();
        emit ViewCreated(token, address(reg), view_);
    }

    /// @notice What StockTokenAllowList asks of its beacon: an address, and not zero.
    function implementation() external view returns (address) {
        return address(this);
    }

    function _setRegistry(IOracleRegistry registry_) internal {
        if (address(registry_).code.length == 0) revert RegistryWithoutCode(address(registry_));
        registry = registry_;
        emit RegistrySet(address(registry_));
    }
}
