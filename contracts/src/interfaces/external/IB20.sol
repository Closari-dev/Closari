// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

/// @notice The one query of Base's B20 factory that is needed here. The factory is a precompile without code.
interface IB20Factory {
    function isB20Initialized(address token) external view returns (bool);
}

/// @notice The ERC-8056 reads of a B20 stock token on Base.
interface IB20Stock {
    function uiMultiplier() external view returns (uint256);
    function newUIMultiplier() external view returns (uint256);
    function effectiveAt() external view returns (uint256);
}

/// @notice Coinbase's oracle registry on Base: the token's multiplier now, and whether its price feed is paused.
interface IOracleRegistry {
    function getOracleParams(address token) external view returns (uint256 multiplier, bool paused);
}
