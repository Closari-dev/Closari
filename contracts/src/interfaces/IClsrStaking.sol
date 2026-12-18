// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

/// @notice $CLSR staking for base-fee discounts only; holds tokens, receives no fees (Backend §3.9).
interface IClsrStaking {
    error NotTimelock();
    error BadTiers();
    error InsufficientStake();
    error ZeroAmount();

    event Staked(address indexed account, uint256 amount);
    event Unstaked(address indexed account, uint256 amount);
    event TiersSet(uint256[3] thresholds);

    function stake(uint256 amount) external;
    function unstake(uint256 amount) external;
    function matureOf(address account) external view returns (uint256);
    /// @notice The lot still warming up, or (0, 0) once it has matured.
    function pendingOf(address account) external view returns (uint256 amount, uint64 since);
    function discountBps(address account) external view returns (uint16);
    /// @notice onlyTimelock; 0 < t1 < t2 < t3.
    function setTiers(uint256[3] calldata thresholds) external;
    function tiers() external view returns (uint256[3] memory thresholds);
}
