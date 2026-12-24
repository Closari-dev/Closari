// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

/// @notice The single USDG house pool that funds every market's budget (Backend §3.7, M7 spec §3).
interface IHousePool {
    error NotFactory();
    error NotMarket();
    error NotRouter();
    error NotTimelock();
    error AlreadyAllocated();
    error BudgetTooLarge();
    error ReserveCapExceeded();
    error QueueFirst();
    error DepositsFrozen();
    error FirstDepositTooSmall();
    error PoolInsolvent();
    error Slippage();
    error InsufficientFreeCash();
    error MarketsTrading();
    error BadLimits();
    error ZeroAmount();

    event Deposit(address indexed from, address indexed receiver, uint256 assets, uint256 shares);
    event WithdrawInstant(
        address indexed owner, address indexed receiver, uint256 shares, uint256 assets, uint256 exitFee
    );
    event WithdrawQueued(uint256 indexed id, address indexed owner, uint256 shares);
    event WithdrawProcessed(uint256 indexed id, uint256 assets);
    event Allocated(address indexed market, uint256 budget);
    event Swept(address indexed market, uint256 budget, uint256 returned);
    /// @notice A queue payout, or a claim of one, that USDG refused (frozen receiver, paused token); it stays owed.
    event WithdrawDeferred(address indexed receiver, uint256 assets);
    /// @notice A deferred payout reached its receiver.
    event WithdrawClaimed(address indexed receiver, uint256 assets);
    event LimitsSet(uint16 maxBudgetBps, uint16 maxReservedBps, uint16 exitFeeBps);

    /// @notice The pool's depositor (HousePool.depositor()) at any time, anybody else within HousePool.depositCap().
    ///         `receiver` gets the shares.
    function deposit(uint256 assets, address receiver, uint256 minShares) external returns (uint256 shares);
    /// @notice Anyone may relay it; `from` pays and must be allowed to deposit (see deposit).
    function depositWithAuthorization(
        address from,
        uint256 assets,
        address receiver,
        uint256 minShares,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 salt,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external returns (uint256);
    /// @notice Pays at once, less the exit fee. A payout USDG refuses reverts the whole call; nothing is deferred.
    function withdrawInstant(uint256 shares, address receiver, uint256 minAssets) external returns (uint256 assets);
    /// @notice Shares worth HousePool.MIN_REQUEST or more; less leaves by withdrawInstant.
    function requestWithdraw(uint256 shares, address receiver) external returns (uint256 id);
    function processQueue(uint256 maxItems) external;
    /// @notice Anyone; pays `receiver` what refused queue payouts left owed to it. Nothing owed: returns. A transfer
    ///         refused again stays owed.
    function claimWithdrawal(address receiver) external;

    function allocate(address market, uint256 budget) external;
    function onMark(int256 dWorst, int256 dBest) external;
    function onSweep(uint256 budget, uint256 returned, uint256 lastWorst, uint256 lastBest) external;
    function addFees(uint256 amount) external;

    /// @notice onlyTimelock. Hard caps: maxBudgetBps ≤ 500, maxReservedBps ≤ 5,000, exitFeeBps ≤ 100.
    function setLimits(uint16 maxBudgetBps, uint16 maxReservedBps, uint16 exitFeeBps) external;
    function limits() external view returns (uint16 maxBudgetBps, uint16 maxReservedBps, uint16 exitFeeBps);

    function freeCash() external view returns (uint256);
    function reserved() external view returns (uint256);
    function queuedAssetsEstimate() external view returns (uint256);
    function navInstant() external view returns (uint256);
    function navDeposit() external view returns (uint256);
    /// @notice True while the oldest unprocessed withdrawal request has matured: made before the current queue window
    ///         opened (the last traded sweep), or at least 24 hours ago. Listing blocks on it.
    function maturedQueuePending() external view returns (bool);
    /// @notice Live markets that have traded at least once; processQueue runs only at 0.
    function tradedLiveMarkets() external view returns (uint256);
    /// @notice USDG owed to `receiver` after a refused payout.
    function owedWithdrawal(address receiver) external view returns (uint256);
}
