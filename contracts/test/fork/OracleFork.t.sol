// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {ISettlementOracle} from "../../src/interfaces/ISettlementOracle.sol";
import {SettlementOracleHarness} from "../harness/SettlementOracleHarness.sol";
import {BaseFork} from "../utils/BaseFork.sol";
import {AggregatorV3Interface} from "@chainlink/AggregatorV3Interface.sol";
import {console2} from "forge-std/Test.sol";

/// @notice The EACAggregatorProxy views the shape and phase checks read.
interface IEACProxy {
    function aggregator() external view returns (address);
    function accessController() external view returns (address);
    function phaseId() external view returns (uint16);
    function phaseAggregators(uint16 phaseId) external view returns (address);
}

/// @notice Base: the close-round check on the real launch proxies, and the proxy facts that the settlement relies on
///         (Chainlink settlement spec §9 "Fork tests").
contract OracleForkTest is BaseFork {
    uint64 internal constant CLOSE = 1_798_059_600; // Wed 2026-12-23 16:00 ET (21:00 UTC)

    SettlementOracleHarness internal h;

    function setUp() public {
        _selectFork();
        if (!enabled) return;
        h = new SettlementOracleHarness();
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
        address feed = _feed(ticker);
        uint80 rid = _lastRoundAtOrBefore(AggregatorV3Interface(feed), CLOSE);
        vm.skip(rid == 0, string.concat(ticker, " has no round of the current phase before the bell"));
        (int256 answer, uint256 updatedAt,) = h.closeRound(feed, rid, CLOSE);
        console2.log(ticker, uint256(answer), updatedAt);
        assertGt(answer, 0);
        assertLe(updatedAt, CLOSE);
        if (uint64(rid) > 1) {
            vm.expectRevert(ISettlementOracle.BadRound.selector);
            h.closeRound(feed, rid - 1, CLOSE); // an older round cannot be chosen
        }
        vm.expectRevert(ISettlementOracle.BadRound.selector);
        h.closeRound(feed, rid + 1, CLOSE); // the next round is after the bell
        if ((rid >> 64) > 1) {
            vm.expectRevert(ISettlementOracle.PhaseMismatch.selector);
            h.closeRound(feed, uint80((uint256((rid >> 64) - 1) << 64) | 1), CLOSE);
        }
    }

    function test_closeRound_NVDA_20261223() public onlyFork {
        _checkRound("NVDA");
    }

    function test_closeRound_TSLA_20261223() public onlyFork {
        _checkRound("TSLA");
    }

    function test_closeRound_PLTR_20261223() public onlyFork {
        _checkRound("PLTR");
    }

    /// @dev Every launch proxy answers, has no access controller and has the EACAggregatorProxy shape the allow-list
    ///      requires (C16): phaseAggregators(phaseId()) is aggregator(). Its current aggregator agrees with it: the
    ///      aggregator's latest round is the proxy's with the phase prefix removed, with the same answer. Base's
    ///      aggregators refuse other contracts and answer an account that asks for itself, which the prank makes this.
    function test_launchProxies_haveTheProxyShape_aggregatorAgrees() public onlyFork {
        string[] memory tickers = _tickers();
        for (uint256 i; i < tickers.length; ++i) {
            address feed = _feed(tickers[i]);
            assertEq(IEACProxy(feed).accessController(), address(0), tickers[i]);
            address agg = IEACProxy(feed).aggregator();
            assertTrue(agg != address(0), tickers[i]);
            assertEq(IEACProxy(feed).phaseAggregators(IEACProxy(feed).phaseId()), agg, tickers[i]);
            (uint80 rid, int256 answer,,,) = AggregatorV3Interface(feed).latestRoundData();
            assertGt(answer, 0, tickers[i]);
            vm.prank(makeAddr("reader"), makeAddr("reader"));
            (uint80 aggRid, int256 aggAnswer,,,) = AggregatorV3Interface(agg).latestRoundData();
            assertEq(uint256(aggRid), uint256(uint64(rid)), tickers[i]);
            assertEq(aggAnswer, answer, tickers[i]);
        }
    }

    /// @dev Spec §4.1 reads `updatedAt` as the time of the block that wrote the round. A fork test cannot see that
    ///      block (the D10 feed check does: `packages/core/scripts/feed-check.ts` finds the round's AnswerUpdated
    ///      event in a block stamped exactly `updatedAt`). What it can pin: no round is stamped after the fork block,
    ///      and the last rounds of the current phase are in time order, which the search over rounds relies on.
    function test_roundTimes_notAfterTheBlock_inOrder() public onlyFork {
        string[] memory tickers = _tickers();
        for (uint256 i; i < tickers.length; ++i) {
            AggregatorV3Interface feed = AggregatorV3Interface(_feed(tickers[i]));
            (uint80 rid,, uint256 startedAt, uint256 updatedAt,) = feed.latestRoundData();
            assertGt(updatedAt, 0, tickers[i]);
            assertLe(updatedAt, block.timestamp, tickers[i]);
            console2.log(tickers[i], "latest round age (s)", block.timestamp - updatedAt);
            if (startedAt <= updatedAt) console2.log("  startedAt to updatedAt (s)", updatedAt - startedAt);
            else console2.log("  startedAt is after updatedAt by (s)", startedAt - updatedAt);
            uint256 later = updatedAt;
            for (uint80 k = 1; k <= 5 && uint64(rid) > k; ++k) {
                (,,, uint256 u,) = feed.getRoundData(rid - k);
                assertGt(u, 0, tickers[i]);
                assertLe(u, later, tickers[i]);
                later = u;
            }
        }
    }

    /// @dev Spec §4.2: the proxy routes an old phase's ids to that phase's aggregator, which still answers through the
    ///      proxy, and an unknown round of an old phase answers zeros or reverts. Checked on every launch proxy past
    ///      phase 1, with the phase-boundary close round through the harness. While every launch proxy is in
    ///      phase 1 this logs that and checks only the phase id.
    function test_oldPhasesStayReadable_throughTheProxy() public onlyFork {
        string[] memory tickers = _tickers();
        uint256 checked;
        for (uint256 i; i < tickers.length; ++i) {
            address feed = _feed(tickers[i]);
            (uint80 latest,,,,) = AggregatorV3Interface(feed).latestRoundData();
            uint16 phase = uint16(latest >> 64);
            assertEq(IEACProxy(feed).phaseId(), phase, tickers[i]);
            if (phase <= 1) continue;
            ++checked;
            _checkOldPhase(tickers[i], feed, phase);
        }
        if (checked == 0) console2.log("every launch proxy is in phase 1 at this block: no earlier phase to read");
    }

    function _checkOldPhase(string memory ticker, address feed, uint16 phase) internal view {
        AggregatorV3Interface f = AggregatorV3Interface(feed);
        uint80 base = uint80(uint256(phase - 1) << 64);
        assertTrue(IEACProxy(feed).phaseAggregators(phase - 1) != address(0), ticker);
        (, int256 a1,, uint256 u1,) = f.getRoundData(base | 1);
        assertGt(u1, 0, ticker);
        assertGt(a1, 0, ticker);
        uint64 last = _lastOfPhase(f, base);
        (bool known, bool reverted) = _probe(f, base | (last + 1));
        assertFalse(known, ticker);
        console2.log(ticker, "old phase", phase - 1);
        console2.log("  answers through the proxy up to round", last);
        console2.log(reverted ? "  its unknown round reverts" : "  its unknown round answers zeros");
        _checkPhaseBoundary(ticker, feed, phase, base | last);
    }

    /// @dev The phase-boundary close round: a bell one second before the current phase's earliest round selects the
    ///      old phase's last round, read through the proxy, with the unknown round after it taken as absent.
    function _checkPhaseBoundary(string memory ticker, address feed, uint16 phase, uint80 lastOldId) internal view {
        AggregatorV3Interface f = AggregatorV3Interface(feed);
        (,,, uint256 curStart,) = f.getRoundData(uint80((uint256(phase) << 64) | 1));
        (,,, uint256 lastOld,) = f.getRoundData(lastOldId);
        if (curStart == 0 || lastOld >= curStart) return;
        (int256 answer, uint256 updatedAt,) = h.closeRound(feed, lastOldId, uint64(curStart - 1));
        assertGt(answer, 0, ticker);
        assertEq(updatedAt, lastOld, ticker);
    }

    /// @dev (known, reverted) for one round read through the proxy; known means updatedAt != 0.
    function _probe(AggregatorV3Interface f, uint80 id) internal view returns (bool known, bool reverted) {
        try f.getRoundData(id) returns (uint80, int256, uint256, uint256 u, uint80) {
            known = u != 0;
        } catch {
            reverted = true;
        }
    }

    /// @dev The last round of the phase at `base` that answers through the proxy, given that its round 1 does.
    function _lastOfPhase(AggregatorV3Interface f, uint80 base) internal view returns (uint64) {
        uint64 lo = 1;
        uint64 hi = 2;
        while (hi <= type(uint32).max) {
            (bool known,) = _probe(f, base | hi);
            if (!known) break;
            (lo, hi) = (hi, hi * 2);
        }
        while (hi - lo > 1) {
            uint64 mid = lo + (hi - lo) / 2;
            (bool known,) = _probe(f, base | mid);
            if (known) lo = mid;
            else hi = mid;
        }
        return lo;
    }
}
