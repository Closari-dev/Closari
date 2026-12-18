// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {IHousePool} from "../../src/interfaces/IHousePool.sol";
import {ILMSRMarket} from "../../src/interfaces/ILMSRMarket.sol";
import {MockUSDG} from "./MockUSDG.sol";

/// @notice Stands in for a funded market in pool unit tests: reports marks and sweeps, serves config().haltTs.
contract StubPoolMarket {
    IHousePool public immutable pool;
    MockUSDG public immutable usdg;
    uint64 public immutable haltTs;

    constructor(IHousePool pool_, MockUSDG usdg_, uint64 haltTs_) {
        pool = pool_;
        usdg = usdg_;
        haltTs = haltTs_;
    }

    function config() external view returns (ILMSRMarket.Config memory c) {
        c.haltTs = haltTs;
    }

    function mark(int256 dWorst, int256 dBest) external {
        pool.onMark(dWorst, dBest);
    }

    /// @dev As the real market: transfer `returned` first, then report. The last marks reported are zeros on purpose:
    ///      the pool must subtract its own stored values.
    function sweep(uint256 budget, uint256 returned) external {
        if (returned != 0) usdg.transfer(address(pool), returned);
        pool.onSweep(budget, returned, 0, 0);
    }
}
