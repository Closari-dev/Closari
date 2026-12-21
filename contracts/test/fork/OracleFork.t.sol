// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {ISettlementOracle} from "../../src/interfaces/ISettlementOracle.sol";
import {SettlementOracleHarness} from "../harness/SettlementOracleHarness.sol";
import {AggregatorV3Interface} from "@chainlink/AggregatorV3Interface.sol";
import {Test, console2} from "forge-std/Test.sol";

/// @notice Chain 4663: the close-round check on the real SPY and NVDA proxies (Chainlink settlement spec §9 "Fork
///         tests"). Runs whenever RPC_4663 is set; skips otherwise.
contract OracleForkTest is Test {
    uint64 internal constant CLOSE_20261117 = 1_794_949_200; // Tue 2026-11-17 16:00 ET (21:00 UTC)

    bool internal enabled;
    string internal cfg;
    SettlementOracleHarness internal h;

    function setUp() public {
        string memory rpc = vm.envOr("RPC_4663", string(""));
        enabled = bytes(rpc).length != 0;
        if (!enabled) return;
        vm.createSelectFork(rpc);
        cfg = vm.readFile(string.concat(vm.projectRoot(), "/config/assets.4663.json"));
        h = new SettlementOracleHarness();
    }

    modifier onlyFork() {
        if (!enabled) vm.skip(true);
        _;
    }

    /// @dev Binary search inside the current phase for the last round with updatedAt ≤ ts; 0 if the phase starts later.
    function _lastRoundAtOrBefore(AggregatorV3Interface agg, uint64 ts) internal view returns (uint80) {
        (uint80 latest,,,,) = agg.latestRoundData();
        uint256 phase = latest >> 64;
        (,,, uint256 first,) = agg.getRoundData(uint80((phase << 64) | 1));
        if (first > ts) return 0;
        uint256 lo = 1;
        uint256 hi = uint64(latest);
        while (lo < hi) {
            uint256 mid = (lo + hi + 1) / 2;
            (,,, uint256 u,) = agg.getRoundData(uint80((phase << 64) | mid));
            if (u != 0 && u <= ts) lo = mid;
            else hi = mid - 1;
        }
        return uint80((phase << 64) | lo);
    }

    function _checkRound(string memory ticker) internal {
        address feed = vm.parseJsonAddress(cfg, string.concat(".assets.", ticker, ".clFeed"));
        uint80 rid = _lastRoundAtOrBefore(AggregatorV3Interface(feed), CLOSE_20261117);
        if (rid == 0) {
            console2.log(ticker, "has no round of the current phase before the bell: nothing to check here");
            return;
        }
        (int256 answer, uint256 updatedAt,) = h.closeRound(feed, rid, CLOSE_20261117);
        console2.log(ticker, uint256(answer), updatedAt);
        assertGt(answer, 0);
        assertLe(updatedAt, CLOSE_20261117);
        if (uint64(rid) > 1) {
            vm.expectRevert(ISettlementOracle.BadRound.selector);
            h.closeRound(feed, rid - 1, CLOSE_20261117); // an older round cannot be chosen
        }
        vm.expectRevert(ISettlementOracle.BadRound.selector);
        h.closeRound(feed, rid + 1, CLOSE_20261117); // the next round is after the bell
        if ((rid >> 64) > 1) {
            vm.expectRevert(ISettlementOracle.PhaseMismatch.selector);
            h.closeRound(feed, uint80((uint256((rid >> 64) - 1) << 64) | 1), CLOSE_20261117);
        }
    }

    function test_closeRound_SPY_20261117() public onlyFork {
        _checkRound("SPY");
    }

    function test_closeRound_NVDA_20261117() public onlyFork {
        _checkRound("NVDA");
    }
}
