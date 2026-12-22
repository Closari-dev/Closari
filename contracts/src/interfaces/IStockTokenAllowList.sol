// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

/// @notice Genuine-token check plus the timelocked token → feed mapping (Backend §3.2, Chainlink settlement spec §10.4).
interface IStockTokenAllowList {
    struct Asset {
        address clFeed; // Chainlink proxy (token terms, 8 decimals); never an aggregator
        uint32 tickPrice8; // strike rounding tick, e.g. 50_000_000 = $0.50
        uint16 tieBandBps; // tie band, [25, 200]; snapshotted per listed day
        uint16 volBps; // close-to-close daily volatility, bps (M2 spec §3)
        uint96 budgetAbove; // per-market budget, USDG base units
        uint96 budgetRange;
        bool listed;
    }

    event AssetSet(address indexed token, Asset asset);

    error NotTimelock();
    error NotGenuine(address token);
    error BadAsset();
    error BadFeedDecimals(uint8 decimals);

    /// @dev token.codehash == PROXY_CODEHASH (the 283-byte proxy embeds the beacon) and the beacon has an implementation.
    function isGenuine(address token) external view returns (bool);
    /// @notice onlyTimelock; reverts unless isGenuine(token), tickPrice8 != 0, clFeed has code, clFeed.decimals() == 8,
    ///         clFeed has the proxy shape (phaseId() and aggregator() non-zero, phaseAggregators(phaseId()) ==
    ///         aggregator()), clFeed.latestRoundData() answers with answer > 0, tieBandBps is within [25, 200] and, when
    ///         listed, volBps ∈ [25, 2000].
    function setAsset(address token, Asset calldata a) external;
    function asset(address token) external view returns (Asset memory);
}
