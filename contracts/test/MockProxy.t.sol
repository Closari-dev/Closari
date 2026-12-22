// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {MockAggregator} from "./mocks/MockAggregator.sol";
import {MockProxy} from "./mocks/MockProxy.sol";
import {Test} from "forge-std/Test.sol";

/// @notice The test and anvil stand-in for a 4663 EACAggregatorProxy (Chainlink settlement spec §9 "Mocks").
contract MockProxyTest is Test {
    MockProxy internal p;

    function setUp() public {
        vm.warp(1_795_000_000);
        p = new MockProxy(8, "RHNVDA / USD");
    }

    function _id(uint256 phase, uint256 n) internal pure returns (uint80) {
        return uint80((phase << 64) | n);
    }

    function test_shape() public view {
        assertEq(p.decimals(), 8);
        assertEq(p.description(), "RHNVDA / USD");
        assertEq(p.version(), 6);
        assertEq(p.phaseId(), 1);
        assertEq(p.aggregator(), address(p.phaseAggregators(1)));
        assertEq(p.accessController(), address(0));
        (uint80 rid, int256 answer,, uint256 updatedAt,) = p.latestRoundData();
        assertEq(rid, _id(1, 0), "an empty phase answers round 0");
        assertEq(answer, 0);
        assertEq(updatedAt, 0);
    }

    function test_push_appendsToTheCurrentPhase() public {
        assertEq(p.push(100e8, 1_795_000_000), _id(1, 1));
        assertEq(p.push(101e8, 1_795_000_100), _id(1, 2));
        (uint80 rid, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 inRound) = p.latestRoundData();
        assertEq(rid, _id(1, 2));
        assertEq(answer, 101e8);
        assertEq(startedAt, 1_795_000_100);
        assertEq(updatedAt, 1_795_000_100);
        assertEq(inRound, _id(1, 2));
        (, answer,, updatedAt,) = p.getRoundData(_id(1, 1));
        assertEq(answer, 100e8);
        assertEq(updatedAt, 1_795_000_000);
    }

    function test_setRoundFull_keepsStartedAt() public {
        p.setRoundFull(_id(1, 7), 99e8, 1_795_000_000, 1_795_000_012);
        (uint80 rid,, uint256 startedAt, uint256 updatedAt,) = p.getRoundData(_id(1, 7));
        assertEq(rid, _id(1, 7));
        assertEq(startedAt, 1_795_000_000);
        assertEq(updatedAt, 1_795_000_012);
        assertEq(p.phaseAggregators(1).latestRound(), 7);
    }

    function test_unknownRound_answersZeros_orRevertsLikeAnOlderAggregator() public {
        p.push(100e8, 1_795_000_000);
        (, int256 answer,, uint256 updatedAt,) = p.getRoundData(_id(1, 5));
        assertEq(answer, 0);
        assertEq(updatedAt, 0);
        p.setRevertOnMissing(true);
        vm.expectRevert(bytes("No data present"));
        p.getRoundData(_id(1, 5));
        p.getRoundData(_id(1, 1)); // a written round still answers
    }

    function test_writeToTheNextPhase_startsIt_oldPhaseStaysReadable() public {
        p.push(100e8, 1_795_000_000);
        p.setRound(_id(2, 1), 102e8, 1_795_000_500);
        assertEq(p.phaseId(), 2);
        (uint80 rid, int256 answer,,,) = p.latestRoundData();
        assertEq(rid, _id(2, 1));
        assertEq(answer, 102e8);
        (, answer,,,) = p.getRoundData(_id(1, 1));
        assertEq(answer, 100e8, "the proxy routes an old phase's ids to that phase's aggregator");
        assertTrue(address(p.phaseAggregators(1)) != address(p.phaseAggregators(2)));
    }

    function test_addPhase_startsAnEmptyPhase() public {
        p.push(100e8, 1_795_000_000);
        p.addPhase();
        assertEq(p.phaseId(), 2);
        (uint80 rid,,, uint256 updatedAt,) = p.latestRoundData();
        assertEq(rid, _id(2, 0));
        assertEq(updatedAt, 0);
        assertEq(p.push(103e8, 1_795_000_900), _id(2, 1));
    }

    function test_unknownPhase_reverts() public {
        vm.expectRevert(bytes("no such phase"));
        p.setRound(_id(3, 1), 1, 1);
        vm.expectRevert(bytes("no such phase"));
        p.getRoundData(_id(2, 1));
        vm.expectRevert(bytes("no such phase"));
        p.getRoundData(_id(0, 1));
    }

    /// On 4663 the aggregators answer direct reads (DualAggregator 1.0.0): the mock does too. Every read Closari makes
    /// still goes through the proxy, for its phase ids; the allow-list refuses an aggregator address by its shape.
    function test_aggregatorsAnswerDirectReads_likeOnChain4663() public {
        p.push(100e8, 1_795_000_000);
        MockAggregator a = p.phaseAggregators(1);
        (uint80 rid, int256 answer,,,) = a.latestRoundData();
        (uint80 prid, int256 panswer,,,) = p.latestRoundData();
        assertEq(rid, 1, "the aggregator's own round id: no phase prefix");
        assertEq(prid, _id(1, 1));
        assertEq(answer, panswer);
        p.setRound(_id(2, 1), 101e8, 1_795_000_100);
        (, int256 a2,,,) = p.phaseAggregators(2).latestRoundData();
        assertEq(a2, 101e8);
        assertEq(address(p.phaseAggregators(p.phaseId())), p.aggregator());
    }

    function test_revertAll_and_accessController() public {
        p.push(100e8, 1_795_000_000);
        p.setRevertAll(true);
        vm.expectRevert(bytes("proxy disabled"));
        p.latestRoundData();
        vm.expectRevert(bytes("proxy disabled"));
        p.getRoundData(_id(1, 1));
        p.setRevertAll(false);
        p.latestRoundData();
        p.setAccessController(address(0xAC));
        assertEq(p.accessController(), address(0xAC));
    }

    /// With a visibility delay K the mock answers what a DualAggregator shows its SVR proxy (spec §4.1): a round written
    /// at T is hidden until T + K < block.timestamp, as if it had not been written yet.
    function test_visibilityDelay_hidesTheNewestRound_thenShowsIt() public {
        uint256 t = 1_795_000_000;
        p.push(100e8, t - 301);
        p.push(101e8, t);
        (uint80 rid, int256 answer,, uint256 at,) = p.latestRoundData();
        assertEq(rid, _id(1, 2), "no delay by default: a round is visible in the second it is written");
        p.setVisibilityDelay(300);
        (rid, answer,, at,) = p.latestRoundData();
        assertEq(rid, _id(1, 1), "the newest round is hidden");
        assertEq(answer, 100e8);
        assertEq(at, t - 301);
        (, answer,, at,) = p.getRoundData(_id(1, 2));
        assertEq(answer, 0);
        assertEq(at, 0, "a hidden round answers zeros");
        vm.warp(t + 300);
        (rid,,,,) = p.latestRoundData();
        assertEq(rid, _id(1, 1), "still hidden at T + K");
        vm.warp(t + 301);
        (rid, answer,,,) = p.latestRoundData();
        assertEq(rid, _id(1, 2), "visible from the second after T + K");
        assertEq(answer, 101e8);
        (,,, at,) = p.getRoundData(_id(1, 2));
        assertEq(at, t);
    }

    function test_visibilityDelay_gaps_nothingVisible_andAnOlderAggregator() public {
        uint256 t = 1_795_000_000;
        p.setRound(_id(1, 3), 100e8, t - 1_000); // rounds 1 and 2 were never written
        p.setRound(_id(1, 6), 101e8, t); // nor 4 and 5
        p.setVisibilityDelay(300);
        (uint80 rid,,,,) = p.latestRoundData();
        assertEq(rid, _id(1, 3), "a gap is not a visible round");
        p.setVisibilityDelay(1_000);
        uint256 at;
        (rid,,, at,) = p.latestRoundData();
        assertEq(rid, _id(1, 0), "nothing visible: the phase answers as an empty one");
        assertEq(at, 0);
        assertEq(p.push(102e8, t), _id(1, 7), "a write continues from the newest round, hidden or not");
        p.setRevertOnMissing(true);
        vm.expectRevert(bytes("No data present"));
        p.getRoundData(_id(1, 6)); // a hidden round is a missing round
        p.setVisibilityDelay(0);
        (rid,,,,) = p.latestRoundData();
        assertEq(rid, _id(1, 7), "0 switches the delay off");
        p.getRoundData(_id(1, 6));
    }

    function test_visibilityDelay_isPerAggregator() public {
        uint256 t = 1_795_000_000;
        p.push(100e8, t);
        p.setVisibilityDelay(300);
        p.setRound(_id(2, 1), 102e8, t);
        assertEq(p.phaseAggregators(1).visibilityDelay(), 300);
        assertEq(p.phaseAggregators(2).visibilityDelay(), 0, "a new aggregator starts without a delay");
        (uint80 rid,,, uint256 at,) = p.latestRoundData();
        assertEq(rid, _id(2, 1));
        (,,, at,) = p.getRoundData(_id(1, 1));
        assertEq(at, 0, "the old phase's round stays hidden");
        p.setVisibilityDelay(5);
        assertEq(p.phaseAggregators(1).visibilityDelay(), 300, "the proxy's setter reaches the current phase only");
        assertEq(p.phaseAggregators(2).visibilityDelay(), 5);
    }

    function test_aggregator_ungatedUse_andDisable() public {
        MockAggregator a = new MockAggregator(8, "RHSPY / USD");
        a.setRound(uint80((uint256(9) << 64) | 3), 5e8, 1_795_000_000); // the phase bits are ignored: key 3
        (uint80 rid, int256 answer,,,) = a.latestRoundData();
        assertEq(rid, 3);
        assertEq(answer, 5e8);
        a.setRevertAll(true);
        vm.expectRevert(bytes("aggregator disabled"));
        a.getRoundData(3);
    }
}
