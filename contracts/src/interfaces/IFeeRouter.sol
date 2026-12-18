// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

/// @notice Immutable 80/10/5/5 fee split: pool / treasury / settler bounties / builder rebates (Backend §3.8).
interface IFeeRouter {
    error UnknownMarket();
    error NotSettlementSource();
    error NotTimelock();
    error ZeroAddress();

    event Distributed(
        address indexed market,
        uint256 total,
        uint256 toPool,
        uint256 toTreasury,
        uint256 toBounty,
        uint256 toBuilders,
        uint256 builderlessToPool
    );
    event BountyFunded(address indexed from, uint256 amount);
    /// @notice `credited = min(requested, bountyBalance())`; the shortfall is dropped, never owed later.
    event BountyCredited(address indexed settler, uint256 requested, uint256 credited);
    event BuilderClaimed(address indexed builder, uint256 amount);
    event TreasuryClaimed(address indexed treasury, uint256 amount);
    event TreasurySet(address treasury);
    /// @notice A payout USDG refused; the amount stays owed and can be claimed again.
    event PayoutDeferred(address indexed to, uint256 amount);

    function distribute(address market) external;
    function claimBuilder(address builder, address[] calldata markets) external;
    /// @notice Oracle or factory only. Never reverts for a funding reason (M1 obligation 4).
    function creditBounty(address settler, uint256 amount) external;
    function claimBounty(address settler) external;
    /// @notice Anyone may fund. Pulls `amount` USDG from the caller into the bounty balance.
    function fundBounty(uint256 amount) external;
    /// @notice Anyone. Pays the accrued 10% to `treasury()`.
    function claimTreasury() external;
    /// @notice onlyTimelock; non-zero.
    function setTreasury(address treasury) external;
    /// @notice What can still be credited: the bounty fund minus what is already owed.
    function bountyBalance() external view returns (uint256);
    function bountyOwed(address settler) external view returns (uint256);
    function bountyOwedTotal() external view returns (uint256);
    function treasury() external view returns (address);
}
