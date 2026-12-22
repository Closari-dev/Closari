// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

/// @notice One Chainlink aggregator: one phase of a proxy. Rounds are keyed by the aggregator's own 64-bit round id
///         (the low 64 bits of whatever id is passed). Like the live 4663 aggregators (DualAggregator 1.0.0) it answers
///         direct reads from anyone: it is not access-gated. Never deployed to a live chain.
contract MockAggregator {
    struct Round {
        int256 answer;
        uint64 startedAt;
        uint64 updatedAt;
    }

    uint8 public immutable decimals;
    string public description;
    uint64 public latestRound;
    bool public revertOnMissing; // an older aggregator reverts for an unknown round; an OCR one answers zeros
    bool public revertAll;
    /// @notice 0: every round is readable at once. K > 0: what a DualAggregator shows the proxy it treats as its SVR
    ///         proxy (settlement spec §4.1): a round written at T is hidden until T + K < block.timestamp. Not modelled:
    ///         the real one steps back through at most maxSyncIterations hidden rounds (20 on NVDA's), then answers with
    ///         its latest secondary round, which can be old or 0.
    uint64 public visibilityDelay;
    mapping(uint64 => Round) internal _rounds;

    constructor(uint8 decimals_, string memory description_) {
        decimals = decimals_;
        description = description_;
    }

    function setRevertOnMissing(bool v) external {
        revertOnMissing = v;
    }

    function setRevertAll(bool v) external {
        revertAll = v;
    }

    function setVisibilityDelay(uint64 k) external {
        visibilityDelay = k;
    }

    /// @dev startedAt = updatedAt.
    function setRound(uint80 roundId, int256 answer, uint256 updatedAt) external {
        setRoundFull(roundId, answer, updatedAt, updatedAt);
    }

    function setRoundFull(uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt) public {
        uint64 id = uint64(roundId);
        _rounds[id] = Round(answer, uint64(startedAt), uint64(updatedAt));
        if (id > latestRound) latestRound = id;
    }

    /// @notice The newest round a reader sees (0: none). `latestRound` is the newest one written.
    function latestVisibleRound() public view returns (uint64 id) {
        id = latestRound;
        uint64 k = visibilityDelay;
        if (k == 0) return id;
        while (id != 0 && (_rounds[id].updatedAt == 0 || _rounds[id].updatedAt + k >= block.timestamp)) --id;
    }

    function getRoundData(uint80 roundId) public view returns (uint80, int256, uint256, uint256, uint80) {
        require(!revertAll, "aggregator disabled");
        Round memory r = _rounds[uint64(roundId)];
        if (visibilityDelay != 0 && uint64(roundId) > latestVisibleRound()) r = Round(0, 0, 0); // hidden
        require(!revertOnMissing || r.updatedAt != 0, "No data present");
        return (roundId, r.answer, r.startedAt, r.updatedAt, roundId);
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return getRoundData(latestVisibleRound());
    }
}
