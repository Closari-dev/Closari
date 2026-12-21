// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {IMarketFactory} from "../src/interfaces/IMarketFactory.sol";
import {SettlementOracleHarness} from "./harness/SettlementOracleHarness.sol";
import {MockAggregator} from "./mocks/MockAggregator.sol";
import {MockProxy} from "./mocks/MockProxy.sol";
import {MockStockToken} from "./mocks/MockStockToken.sol";
import {Test} from "forge-std/Test.sol";

/// @notice The TypeScript reference's vectors (packages/core/scripts/gen-vectors.ts) run against the oracle's own
///         close-round check, guards and tie band (Chainlink settlement spec §11.2).
contract SettlementVectorsTest is Test {
    SettlementOracleHarness internal h;
    string internal json;

    function setUp() public {
        h = new SettlementOracleHarness();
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
                (int256 answer, uint256 at,) = h.closeRound(address(feed), want, c);
                assertLe(at, c, name);
                assertGt(answer, 0, name);
            } else {
                vm.expectRevert();
                h.closeRound(address(feed), ids[j], c);
            }
        }
        vm.expectRevert();
        h.closeRound(address(feed), 0, c);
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
}
