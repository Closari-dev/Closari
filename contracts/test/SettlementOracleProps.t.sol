// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {ISettlementOracle} from "../src/interfaces/ISettlementOracle.sol";
import {SettlementOracleHarness} from "./harness/SettlementOracleHarness.sol";
import {SettlementFixture} from "./utils/SettlementFixture.sol";
import {Test} from "forge-std/Test.sol";

/// @notice Chainlink settlement spec §4.2 and I18 as properties. After `_listAndFund` the feed holds phase-1 rounds 1
///         (THU_OPEN − 3 h) and 2 (FRI_OPEN − 3 h); each run adds rounds before, at and after the bell, and may switch
///         the aggregator (`_shape`).
contract SettlementOraclePropsTest is SettlementFixture {
    int64 internal constant P = NVDA_PRICE;

    struct Shape {
        uint80 close; // the close round (spec §4.1)
        uint256 cur; // the proxy's current phase
        bool curBeforeBell; // the current phase holds a round at or before the bell
        uint256 maxRound; // the highest aggregator round id written in any phase
    }

    function _id(uint256 phase, uint256 n) internal pure returns (uint80) {
        return uint80((phase << 64) | n);
    }

    /// @dev A feed around the bell, from the bytes of `seed`:
    ///      byte 0: `b` more phase-1 rounds before the bell, at FC − 600 + 100 i (0 to 5);
    ///      byte 1: odd when phase 1 also writes a round exactly at the bell;
    ///      byte 2: `a` phase-1 rounds after the bell, at FC + 1 + 60 i (0 to 4), all written before any switch;
    ///      byte 3: the aggregator switch: 0 none; 1 a new, empty phase; 2 a new phase whose earliest round is exactly
    ///              at the bell; 3 a new phase whose earliest round is after it; 4 a new phase with rounds at FC − 30 and
    ///              exactly at the bell;
    ///      byte 4: `k` more new-phase rounds after the bell, at FC + 300 + 60 i (0 to 3).
    function _shape(uint256 seed) internal returns (Shape memory s) {
        uint256 b = bound(uint8(seed), 0, 5);
        for (uint256 i; i < b; ++i) {
            _roundAt(P, FC - 600 + 100 * i);
        }
        uint256 n1 = 2 + b;
        if (uint8(seed >> 8) % 2 == 1) {
            _roundAt(P + 1, FC);
            ++n1;
        }
        s.close = _id(1, n1);
        uint256 a = bound(uint8(seed >> 16), 0, 4);
        for (uint256 i; i < a; ++i) {
            _roundAt(P + 2, FC + 1 + 60 * i);
        }
        s.maxRound = n1 + a;
        s.cur = 1;
        uint256 sw = bound(uint8(seed >> 24), 0, 4);
        if (sw == 0) return s;
        feed.addPhase();
        s.cur = 2;
        if (sw == 1) return s;
        uint256 n2;
        if (sw == 4) {
            _roundAt(P + 3, FC - 30);
            ++n2;
        }
        if (sw == 2 || sw == 4) {
            _roundAt(P + 4, FC);
            s.close = _id(2, ++n2);
            s.curBeforeBell = true;
        } else {
            _roundAt(P + 5, FC + 250);
            ++n2;
        }
        uint256 k = bound(uint8(seed >> 32), 0, 3);
        for (uint256 i; i < k; ++i) {
            _roundAt(P + 6, FC + 300 + 60 * i);
        }
        n2 += k;
        if (n2 > s.maxRound) s.maxRound = n2;
    }

    /// @dev The error a wrong hint must raise (spec §4.2): round 0 and every other round of the current phase are
    ///      BadRound; in the phase before, PhaseMismatch when the current phase holds a round at or before the bell,
    ///      else BadRound; any other phase PhaseMismatch.
    function _wrongHintError(Shape memory s, uint256 p, uint256 r) internal pure returns (bytes4) {
        if (r == 0 || p == s.cur) return ISettlementOracle.BadRound.selector;
        if (s.cur > 1 && p + 1 == s.cur && !s.curBeforeBell) return ISettlementOracle.BadRound.selector;
        return ISettlementOracle.PhaseMismatch.selector;
    }

    /// Any hint other than the close round reverts, with the error §4.2 assigns; the close round settles. The feed
    /// shapes include a round exactly at the bell, a new phase whose earliest round is exactly at the bell, and an old
    /// phase that keeps writing after the bell before the switch.
    /// forge-config: default.fuzz.runs = 256
    /// forge-config: release.fuzz.runs = 100000
    function testFuzz_onlyTheCloseRoundSettles(uint256 seed, uint256 phase, uint256 n) public {
        _listAndFund();
        Shape memory s = _shape(seed);
        uint256 p = bound(phase, 0, s.cur + 1);
        uint256 r = bound(n, 0, s.maxRound + 1);
        // One run in eight names the close round. Hashed, because the fuzzer draws many small values: a test on the high
        // bits of `phase` would name it in most runs and leave few wrong hints.
        uint80 hint = uint256(keccak256(abi.encode(phase, n))) % 8 == 0 ? s.close : _id(p, r);
        vm.warp(FC + 600);
        vm.prank(keeper);
        if (hint == s.close) {
            so.settleClose(address(nvda), FRI, hint);
            assertEq(_close().roundId, s.close);
            assertTrue(_close().final_);
        } else {
            vm.expectRevert(_wrongHintError(s, p, r));
            so.settleClose(address(nvda), FRI, hint);
        }
    }

    /// The adversarial settler on one feed shape: every round id of every phase from 0 to the current one plus one,
    /// rounds 0 to one past the highest written, reverts with its §4.2 error, except the close round, which settles.
    /// forge-config: default.fuzz.runs = 256
    /// forge-config: release.fuzz.runs = 100000
    function testFuzz_everyHintButTheCloseRoundReverts(uint256 seed) public {
        _listAndFund();
        Shape memory s = _shape(seed);
        vm.warp(FC + 600);
        for (uint256 p; p <= s.cur + 1; ++p) {
            for (uint256 r; r <= s.maxRound + 1; ++r) {
                if (_id(p, r) == s.close) continue;
                vm.prank(keeper);
                vm.expectRevert(_wrongHintError(s, p, r));
                so.settleClose(address(nvda), FRI, _id(p, r));
            }
        }
        _settleAs(keeper, s.close);
        assertEq(_close().roundId, s.close);
    }

    /// C31: when an aggregator hides new rounds from this proxy for any cutoff up to SETTLE_DELAY, the outcome is the
    /// same as when it hides nothing. Up to C + SETTLE_DELAY every hint is TooEarly; at any second of the window, the
    /// earliest one included, the close round settles and any other hint reverts with its §4.2 error. The mock hides by
    /// the cutoff only: it does not model the real aggregator's maxSyncIterations cap, the second condition of §4.1.
    /// forge-config: default.fuzz.runs = 256
    /// forge-config: release.fuzz.runs = 100000
    function testFuzz_visibility_anyCutoffUpToSettleDelay_sameCloseRound(
        uint256 seed,
        uint256 hintSeed,
        uint256 cutoff1,
        uint256 cutoff2,
        uint256 dt
    ) public {
        _listAndFund();
        Shape memory s = _shape(seed);
        uint256 d = so.SETTLE_DELAY();
        feed.phaseAggregators(1).setVisibilityDelay(_cutoff(cutoff1, d));
        if (s.cur == 2) feed.setVisibilityDelay(_cutoff(cutoff2, d));
        uint256 p = bound(uint64(hintSeed), 0, s.cur + 1);
        uint256 r = bound(uint64(hintSeed >> 64), 0, s.maxRound + 1);
        uint80 hint = _id(p, r);
        vm.warp(FC + bound(uint64(hintSeed >> 128), 0, d));
        vm.prank(keeper);
        vm.expectRevert(ISettlementOracle.TooEarly.selector);
        so.settleClose(address(nvda), FRI, hint);
        vm.warp(FC + (dt % 2 == 0 ? d + 1 : bound(dt, d + 1, so.SETTLE_WINDOW())));
        if (hint != s.close) {
            vm.prank(keeper);
            vm.expectRevert(_wrongHintError(s, p, r));
            so.settleClose(address(nvda), FRI, hint);
        }
        _settleAs(keeper, s.close);
        assertEq(_close().roundId, s.close);
    }

    /// @dev 0 to `d` seconds; one in two is `d` itself.
    function _cutoff(uint256 x, uint256 d) internal pure returns (uint64) {
        return uint64(x % 2 == 0 ? d : bound(x, 0, d));
    }

    /// I18: the stored result is the same whoever calls; only the bounty's recipient differs.
    /// forge-config: default.fuzz.runs = 256
    /// forge-config: release.fuzz.runs = 100000
    function testFuzz_resultDoesNotDependOnTheCaller(address who, int256 answer, uint256 age) public {
        vm.assume(who != address(0) && who != address(vm));
        _listAndFund();
        uint80 rid = _roundAt(bound(answer, -1e9, 1e13), FC - bound(age, 0, 100_000));
        vm.warp(FS);
        uint256 snap = vm.snapshotState();
        _settleAs(keeper, rid);
        bytes32 byKeeper = keccak256(abi.encode(_close()));
        vm.revertToState(snap);
        _settleAs(who, rid);
        assertEq(keccak256(abi.encode(_close())), byKeeper);
    }

    /// I18 on every feed shape of `_shape` and at any time in the window: from the same state, two callers store the
    /// same result, and it is the close round's.
    /// forge-config: default.fuzz.runs = 256
    /// forge-config: release.fuzz.runs = 100000
    function testFuzz_resultDoesNotDependOnTheCaller_onEveryFeedShape(address who, uint256 seed, uint256 dt) public {
        vm.assume(who != address(0) && who != address(vm));
        _listAndFund();
        Shape memory s = _shape(seed);
        vm.warp(FC + bound(dt, 600, so.SETTLE_WINDOW()));
        uint256 snap = vm.snapshotState();
        _settleAs(keeper, s.close);
        bytes32 byKeeper = keccak256(abi.encode(_close()));
        vm.revertToState(snap);
        _settleAs(who, s.close);
        assertEq(keccak256(abi.encode(_close())), byKeeper);
        assertEq(_close().roundId, s.close);
    }
}

/// @notice The band rule (spec §6.2) against its two-sided form:
///         |S − E| × 10,000 ≤ b × S  ⇔  S × (10,000 − b) ≤ E × 10,000 ≤ S × (10,000 + b).
contract SettlementOracleTiePropsTest is Test {
    SettlementOracleHarness internal h;

    function setUp() public {
        h = new SettlementOracleHarness();
    }

    function _twoSided(uint256 s8, uint256 e8, uint256 b) internal pure returns (bool) {
        return s8 * (10_000 - b) <= e8 * 10_000 && e8 * 10_000 <= s8 * (10_000 + b);
    }

    function testFuzz_tieBand_matchesTheTwoSidedForm(uint64 s, uint64 e, uint16 band) public view {
        uint256 s8 = bound(s, 1, 1e15);
        uint256 e8 = bound(e, 1, 1e15);
        uint256 b = bound(band, 25, 200);
        assertEq(h.tie(int256(s8), int256(e8), uint16(b)), _twoSided(s8, e8, b));
    }

    /// @dev The same next to the band's edges, where independent draws of S and E rarely land: E is S moved by up to
    ///      2.5% and then by a few units, so exact equality on either side is reached.
    function testFuzz_tieBand_matchesTheTwoSidedForm_nearTheEdges(uint64 s, int16 d, int8 j, uint16 band) public view {
        uint256 s8 = bound(s, 10_000, 1e15);
        uint256 b = bound(band, 25, 200);
        int256 moved = int256(s8) * (10_000 + bound(d, -250, 250)) / 10_000 + bound(j, -4, 4);
        uint256 e8 = uint256(moved);
        assertEq(h.tie(int256(s8), moved, uint16(b)), _twoSided(s8, e8, b));
    }
}

/// @notice The same with markets of 4 USDG.
/// forge-config: default.fuzz.runs = 256
/// forge-config: release.fuzz.runs = 100000
contract SettlementOraclePropsSmallTest is SettlementOraclePropsTest {
    constructor() {
        BUDGET = 4e6;
    }
}
