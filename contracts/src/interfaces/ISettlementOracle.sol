// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

/// @notice One close result per (token, dayId), read from the asset's Chainlink proxy
///         (Chainlink settlement spec §4).
interface ISettlementOracle {
    enum VoidReason {
        NONE,
        CONF_WIDE, // retired: never emitted
        DIVERGENCE, // retired: never emitted
        TIE_ZONE,
        CORP_ACTION,
        ORACLE_PAUSED,
        NO_PRICE,
        NO_OPEN, // retired: never emitted
        BAD_PRICE,
        GUARDIAN,
        STALE
    }

    error NotListed(address token, uint32 dayId);
    error TooEarly();
    error TooLate();
    error AlreadyFinal();
    error NotFinal();
    error PhaseMismatch();
    error BadRound();
    error NotTimelock();
    error BountyTooHigh();

    struct CloseResult {
        int64 price8; // the close round's answer, token terms, 8 decimals; 0 when it is unusable or absent
        uint80 roundId; // the close round; 0 for NO_PRICE
        uint64 updatedAt; // the close round's updatedAt
        bool final_;
        VoidReason dayVoid;
    }

    event CloseSettled(
        address indexed token,
        uint32 indexed dayId,
        uint80 roundId,
        int256 answer,
        uint64 updatedAt,
        uint80 latestRoundId,
        VoidReason dayVoid
    );
    event DayFinal(address indexed token, uint32 indexed dayId, int64 price8, VoidReason dayVoid);
    event BountiesSet(uint96 closeBounty, uint96 batchBounty);

    /// @notice Permissionless. `roundId` must be the close round (spec §4.2); final at once.
    function settleClose(address token, uint32 dayId, uint80 roundId) external;
    /// @notice Permissionless. No close by closeTs + SETTLE_WINDOW: final as NO_PRICE, no bounty.
    function voidExpired(address token, uint32 dayId) external;
    function settleMarkets(address token, uint32 dayId, uint256 from, uint256 to) external;

    /// @notice onlyTimelock. Each amount ≤ 5 USDG (5e6).
    function setBounties(uint96 closeBounty, uint96 batchBounty) external;
    function bounties() external view returns (uint96 closeBounty, uint96 batchBounty);
    function closeResult(address token, uint32 dayId) external view returns (CloseResult memory);
}
