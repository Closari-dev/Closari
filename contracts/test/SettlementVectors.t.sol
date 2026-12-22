// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {IMarketFactory} from "../src/interfaces/IMarketFactory.sol";
import {MarketFactoryHarness} from "./harness/MarketFactoryHarness.sol";
import {SettlementOracleHarness} from "./harness/SettlementOracleHarness.sol";
import {MockAggregator} from "./mocks/MockAggregator.sol";
import {MockProxy} from "./mocks/MockProxy.sol";
import {MockStockToken} from "./mocks/MockStockToken.sol";
import {Test} from "forge-std/Test.sol";

/// @notice The TypeScript reference's vectors (packages/core/scripts/gen-vectors.ts) run against the oracle's own
///         close-round check, guards and tie band, and the factory's reference guards and skip reason 6
///         (Chainlink settlement spec §11.2).
contract SettlementVectorsTest is Test {
    SettlementOracleHarness internal h;
    MarketFactoryHarness internal fh;
    string internal json;

    function setUp() public {
        h = new SettlementOracleHarness();
        fh = new MarketFactoryHarness();
        json = vm.readFile(string.concat(vm.projectRoot(), "/test/vectors/settlement.json"));
    }

    function _k(string memory list, uint256 i, string memory field) internal pure returns (string memory) {
        return string.concat(".", list, "[", vm.toString(i), "].", field);
    }

    function test_closeRule_vectors() public {
        uint256 n = vm.parseJsonUint(json, ".closeRuleCount");
        assertGt(n, 8);
        for (uint256 i; i < n; ++i) {
            _closeCase(i);
        }
    }

    /// @dev Builds the case's proxy, then: the expected round passes closeRound, every other round of the case and
    ///      round id 0 revert (BadRound or PhaseMismatch); with no expected round, every id reverts.
    function _closeCase(uint256 i) internal {
        MockProxy feed = new MockProxy(8, "VECTOR / USD");
        uint64 c = uint64(vm.parseJsonUint(json, _k("closeRule", i, "closeTs")));
        uint256 m = vm.parseJsonUint(json, _k("closeRule", i, "roundCount"));
        uint80[] memory ids = new uint80[](m);
        for (uint256 j; j < m; ++j) {
            string memory p = string.concat(_k("closeRule", i, "rounds"), "[", vm.toString(j), "]");
            ids[j] = uint80(vm.parseJsonUint(json, string.concat(p, ".roundId")));
            feed.setRound(
                ids[j],
                vm.parseJsonInt(json, string.concat(p, ".answer")),
                vm.parseJsonUint(json, string.concat(p, ".updatedAt"))
            );
        }
        uint16 current = uint16(vm.parseJsonUint(json, _k("closeRule", i, "currentPhase")));
        while (feed.phaseId() < current) {
            feed.addPhase();
        }
        if (vm.parseJsonBool(json, _k("closeRule", i, "oldAggregatorReverts"))) {
            MockAggregator(address(feed.phaseAggregators(current - 1))).setRevertOnMissing(true);
        }
        uint80 want = uint80(vm.parseJsonUint(json, _k("closeRule", i, "expected")));
        string memory name = vm.parseJsonString(json, _k("closeRule", i, "name"));
        for (uint256 j; j < m; ++j) {
            if (ids[j] == want) {
                _checkWanted(feed, i, j, c, name);
            } else {
                vm.expectRevert();
                h.closeRound(address(feed), ids[j], c);
            }
        }
        vm.expectRevert();
        h.closeRound(address(feed), 0, c);
    }

    /// @dev The expected round passes closeRound with the vector's own answer and updatedAt.
    function _checkWanted(MockProxy feed, uint256 i, uint256 j, uint64 c, string memory name) internal view {
        string memory p = string.concat(_k("closeRule", i, "rounds"), "[", vm.toString(j), "]");
        (int256 answer, uint256 at,) =
            h.closeRound(address(feed), uint80(vm.parseJsonUint(json, string.concat(p, ".roundId"))), c);
        assertEq(answer, vm.parseJsonInt(json, string.concat(p, ".answer")), name);
        assertEq(at, vm.parseJsonUint(json, string.concat(p, ".updatedAt")), name);
        assertLe(at, c, name);
    }

    function test_guard_vectors() public {
        uint256 n = vm.parseJsonUint(json, ".guardsCount");
        for (uint256 i; i < n; ++i) {
            MockStockToken t = new MockStockToken(1e18);
            if (vm.parseJsonBool(json, _k("guards", i, "corpAction"))) t.setMultiplier(2e18);
            if (vm.parseJsonBool(json, _k("guards", i, "oraclePaused"))) t.setOraclePaused(true);
            IMarketFactory.DayInfo memory d;
            d.createdTs = 1;
            d.closeTs = uint64(vm.parseJsonUint(json, _k("guards", i, "closeTs")));
            d.multiplierSnapshot = 1e18;
            d.refPrice8 = int64(vm.parseJsonInt(json, _k("guards", i, "refPrice8")));
            uint8 got = h.guards(
                address(t),
                d,
                vm.parseJsonInt(json, _k("guards", i, "answer")),
                vm.parseJsonUint(json, _k("guards", i, "updatedAt"))
            );
            assertEq(
                got,
                vm.parseJsonUint(json, _k("guards", i, "expected")),
                vm.parseJsonString(json, _k("guards", i, "name"))
            );
        }
    }

    function test_tie_vectors() public view {
        uint256 n = vm.parseJsonUint(json, ".tieCount");
        for (uint256 i; i < n; ++i) {
            bool got = h.tie(
                vm.parseJsonInt(json, _k("tie", i, "s")),
                vm.parseJsonInt(json, _k("tie", i, "edge")),
                uint16(vm.parseJsonUint(json, _k("tie", i, "band")))
            );
            assertEq(
                got, vm.parseJsonBool(json, _k("tie", i, "expected")), vm.parseJsonString(json, _k("tie", i, "name"))
            );
        }
    }

    function test_narrow_vectors() public view {
        uint256 n = vm.parseJsonUint(json, ".narrowCount");
        for (uint256 i; i < n; ++i) {
            int256[] memory raw = vm.parseJsonIntArray(json, _k("narrow", i, "edges"));
            int64[] memory e = new int64[](raw.length);
            for (uint256 j; j < raw.length; ++j) {
                e[j] = int64(raw[j]);
            }
            assertEq(
                fh.narrowBucket(e, uint16(vm.parseJsonUint(json, _k("narrow", i, "band")))),
                vm.parseJsonBool(json, _k("narrow", i, "expected")),
                vm.parseJsonString(json, _k("narrow", i, "name"))
            );
        }
    }

    function test_reference_vectors() public {
        uint256 n = vm.parseJsonUint(json, ".referenceCount");
        for (uint256 i; i < n; ++i) {
            _referenceCase(i);
        }
    }

    /// @dev The proxy's latest round is the vector's answer and updatedAt at time `now`; the factory's reference check
    ///      passes ("ok") or reverts with the named error.
    function _referenceCase(uint256 i) internal {
        MockProxy feed = new MockProxy(8, "VECTOR / USD");
        feed.setRound(
            uint80((uint256(1) << 64) | 1),
            vm.parseJsonInt(json, _k("reference", i, "answer")),
            vm.parseJsonUint(json, _k("reference", i, "updatedAt"))
        );
        vm.warp(vm.parseJsonUint(json, _k("reference", i, "now")));
        uint32 tick = uint32(vm.parseJsonUint(json, _k("reference", i, "tickPrice8")));
        string memory got = "ok";
        int256 prevClose8 = vm.parseJsonInt(json, _k("reference", i, "prevClose8"));
        try fh.referenceFromFeed(address(feed), tick, prevClose8) {}
        catch (bytes memory err) {
            got = _errorName(bytes4(err));
        }
        assertEq(
            got,
            vm.parseJsonString(json, _k("reference", i, "expected")),
            vm.parseJsonString(json, _k("reference", i, "name"))
        );
    }

    function _errorName(bytes4 sel) internal pure returns (string memory) {
        if (sel == IMarketFactory.BadReferencePrice.selector) return "BadReferencePrice";
        if (sel == IMarketFactory.ReferenceStale.selector) return "ReferenceStale";
        return "unexpected error";
    }
}
