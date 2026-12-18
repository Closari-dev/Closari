// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {IHousePool} from "../../src/interfaces/IHousePool.sol";
import {ILMSRMarket} from "../../src/interfaces/ILMSRMarket.sol";
import {MockUSDG} from "./MockUSDG.sol";

/// @notice Stands in for a funded market in pool unit tests: reports marks and sweeps, serves config().haltTs, and
///         answers state() and feeEscrow() for the pool's sweep check. By default it sweeps as a resolved market whose
///         fees are already distributed; `setFinal` sets another state or undistributed fees.
contract StubPoolMarket {
    IHousePool public immutable pool;
    MockUSDG public immutable usdg;
    uint64 public immutable haltTs;

    /// @dev Ghost values kept test-side from the inputs only (never read from the pool): the running worst and best
    ///      offsets reported through `mark`, whether it traded and whether it swept.
    int256 public ghostWorst;
    int256 public ghostBest;
    bool public ghostTraded;
    bool public ghostSwept;

    ILMSRMarket.State public state = ILMSRMarket.State.Resolved;
    uint256 public feeEscrow;

    constructor(IHousePool pool_, MockUSDG usdg_, uint64 haltTs_) {
        pool = pool_;
        usdg = usdg_;
        haltTs = haltTs_;
    }

    function config() external view returns (ILMSRMarket.Config memory c) {
        c.haltTs = haltTs;
    }

    function setFinal(ILMSRMarket.State state_, uint256 feeEscrow_) external {
        state = state_;
        feeEscrow = feeEscrow_;
    }

    function mark(int256 dWorst, int256 dBest) external {
        pool.onMark(dWorst, dBest);
        ghostWorst += dWorst;
        ghostBest += dBest;
        ghostTraded = true;
    }

    /// @dev As the real market: transfer `returned` first, then report. The last marks reported are zeros on purpose:
    ///      the pool must subtract its own stored values.
    function sweep(uint256 budget, uint256 returned) external {
        if (returned != 0) usdg.transfer(address(pool), returned);
        pool.onSweep(budget, returned, 0, 0);
        ghostSwept = true;
    }
}
