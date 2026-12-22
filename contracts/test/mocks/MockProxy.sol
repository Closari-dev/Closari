// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {MockAggregator} from "./MockAggregator.sol";

/// @notice An EACAggregatorProxy (version 6) for tests and anvil (Chainlink settlement spec §9 "Mocks"). Round ids are
///         (phaseId << 64) | aggregator round; every read goes to the aggregator of the id's phase. The aggregators
///         answer direct reads too, as on chain 4663. Setters are permissionless: DeployLocal refuses a live chain.
contract MockProxy {
    uint256 public constant version = 6;

    uint8 public immutable decimals;
    string public description;
    uint16 public phaseId;
    address public accessController;
    bool public revertAll;
    mapping(uint16 => MockAggregator) public phaseAggregators;

    constructor(uint8 decimals_, string memory description_) {
        decimals = decimals_;
        description = description_;
        addPhase();
    }

    function aggregator() external view returns (address) {
        return address(phaseAggregators[phaseId]);
    }

    /// @notice A new aggregator becomes the current phase, empty (Chainlink's confirmAggregator).
    function addPhase() public returns (MockAggregator a) {
        a = new MockAggregator(decimals, description);
        phaseId += 1;
        phaseAggregators[phaseId] = a;
    }

    /// @notice Writes round `roundId` into its phase's aggregator (startedAt = updatedAt). A round of phase
    ///         `phaseId + 1` starts that phase.
    function setRound(uint80 roundId, int256 answer, uint256 updatedAt) external {
        setRoundFull(roundId, answer, updatedAt, updatedAt);
    }

    function setRoundFull(uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt) public {
        uint16 p = uint16(roundId >> 64);
        if (p == phaseId + 1) addPhase();
        require(p != 0 && p <= phaseId, "no such phase");
        phaseAggregators[p].setRoundFull(roundId, answer, startedAt, updatedAt);
    }

    /// @notice Appends the next round of the current phase; returns its proxy round id.
    function push(int256 answer, uint256 updatedAt) external returns (uint80 roundId) {
        MockAggregator a = phaseAggregators[phaseId];
        roundId = uint80((uint256(phaseId) << 64) | (a.latestRound() + 1));
        a.setRoundFull(roundId, answer, updatedAt, updatedAt);
    }

    function setRevertAll(bool v) external {
        revertAll = v;
    }

    /// @notice Makes the current phase's aggregator revert for rounds it never wrote (an older aggregator).
    function setRevertOnMissing(bool v) external {
        phaseAggregators[phaseId].setRevertOnMissing(v);
    }

    /// @notice Hides each round of the current phase until `k` seconds after its write, as if this proxy were its
    ///         aggregator's SVR proxy (see MockAggregator.visibilityDelay).
    function setVisibilityDelay(uint64 k) external {
        phaseAggregators[phaseId].setVisibilityDelay(k);
    }

    function setAccessController(address c) external {
        accessController = c;
    }

    function getRoundData(uint80 roundId) public view returns (uint80, int256, uint256, uint256, uint80) {
        require(!revertAll, "proxy disabled");
        MockAggregator a = phaseAggregators[uint16(roundId >> 64)];
        require(address(a) != address(0), "no such phase");
        (, int256 answer, uint256 startedAt, uint256 updatedAt,) = a.getRoundData(uint80(uint64(roundId)));
        return (roundId, answer, startedAt, updatedAt, roundId);
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return getRoundData(uint80((uint256(phaseId) << 64) | phaseAggregators[phaseId].latestVisibleRound()));
    }
}
