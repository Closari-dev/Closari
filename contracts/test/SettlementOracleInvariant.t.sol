// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {LMSRMarket} from "../src/LMSRMarket.sol";
import {SettlementOracle} from "../src/SettlementOracle.sol";
import {ILMSRMarket} from "../src/interfaces/ILMSRMarket.sol";
import {ISettlementOracle} from "../src/interfaces/ISettlementOracle.sol";
import {MockProxy} from "./mocks/MockProxy.sol";
import {SettlementFixture} from "./utils/SettlementFixture.sol";
import {Test} from "forge-std/Test.sol";

/// @notice An adversarial settler on a live feed: any caller names any round id at any time; the feed keeps writing
///         rounds (before, exactly at and after the bell; the old aggregator also after a switch), changes aggregator
///         (sometimes with an earliest round exactly at the bell, sometimes after the old one wrote past the bell), may
///         hide each new round for up to SETTLE_DELAY as an aggregator does from its SVR proxy (C31), and its proxy may
///         revert; anyone calls voidExpired and settleMarkets in any order. The handler records every round, hidden or
///         not, so it knows the close round (spec §4.1). The expected round is computed in the same call as the
///         settlement, from the feed as it stands at that block: I18 is a function of chain state at the settling
///         block, so a switch inside the window may change the close round (spec §16, a known issue) and the model
///         follows it. Half of the answers are wild and mostly end the day BAD_PRICE; the other half are near the day's
///         reference, so that days also settle with a price, markets resolve and markets tie (`answerOf`).
contract OracleHandler is Test {
    struct Rnd {
        uint16 phase;
        uint64 n;
        uint64 updatedAt;
        int256 answer;
    }

    address internal constant OTHER = address(0xC105E);
    bytes32 internal constant PROXY_DOWN = keccak256(abi.encodeWithSignature("Error(string)", "proxy disabled"));

    SettlementOracle internal so;
    MockProxy internal feed;
    address internal token;
    uint32 internal day;
    uint64 internal bell;
    uint64 internal delay;
    uint64 internal window;
    Rnd[] internal rounds;
    address[] internal markets;
    int256 internal ref;
    int256[] internal edges; // every edge of the day's markets

    bool public panicked;
    bool public unexpected; // a revert outside the oracle's interface (or the proxy's own, while it is down)
    bool public changed; // I8
    bool public wrongRound; // I18: a settlement stored a round other than the close round
    bool public wrongData; // I18: a settlement stored a price8 or updatedAt other than the close round's
    bool public callerDependent; // I18: two callers from the same state got different outcomes
    bool public closeRoundRefused; // I18 and I14: the close round, in the window, not final, proxy up, reverted
    bool internal sawFinal;
    bytes32 internal finalHash;
    uint256 public settled;
    // Boundary coverage, logged with LOG_ORACLE=true and asserted reachable by the suite's example test.
    uint256 public roundsAtBell;
    uint256 public switchesAtBell;
    uint256 public switchesAfterOldWroteAfterBell;
    uint256 public settledFromOldPhase;
    uint256 public settledBehindACutoff;

    constructor(SettlementOracle so_, MockProxy feed_, address token_, uint32 day_, uint64 bell_) {
        (so, feed, token, day, bell) = (so_, feed_, token_, day_, bell_);
        (delay, window) = (so_.SETTLE_DELAY(), so_.SETTLE_WINDOW());
        (uint80 latest,,,,) = feed_.latestRoundData();
        uint16 p = uint16(latest >> 64);
        for (uint64 n = 1; n <= uint64(latest); ++n) {
            (, int256 a,, uint256 at,) = feed_.getRoundData(_id(p, n));
            rounds.push(Rnd(p, n, uint64(at), a));
        }
    }

    /// @dev The day the answers are drawn around.
    function setDay(address[] memory markets_, int256 ref_) external {
        (markets, ref) = (markets_, ref_);
        for (uint256 i; i < markets_.length; ++i) {
            if (markets_[i] == address(0)) continue;
            int64[] memory e = LMSRMarket(markets_[i]).config().edges;
            for (uint256 j; j < e.length; ++j) {
                edges.push(e[j]);
            }
        }
    }

    function _id(uint16 p, uint64 n) internal pure returns (uint80) {
        return uint80((uint256(p) << 64) | n);
    }

    /// @notice The answer a drawn value stands for. Of eight, four are wild (−$10 to $100,000: mostly outside the jump
    ///         guard, some zero or negative), three lie within ±6% of the reference, and one lies within 49 bps of a
    ///         market's edge, where that market ties at the 50 bps band.
    function answerOf(int256 raw) public view returns (int256) {
        uint256 r = uint256(keccak256(abi.encode(raw)));
        if (r % 8 < 4) return bound(raw, -1e9, 1e13);
        if (r % 8 < 7) return ref * (9_400 + int256((r >> 8) % 1_201)) / 10_000;
        return edges[(r >> 8) % edges.length] * (9_951 + int256((r >> 64) % 99)) / 10_000;
    }

    /// @notice How the day's markets stand now.
    function outcomes() external view returns (uint256 resolved, uint256 ties, uint256 otherVoids) {
        for (uint256 i; i < markets.length; ++i) {
            if (markets[i] == address(0)) continue;
            LMSRMarket m = LMSRMarket(markets[i]);
            if (m.state() == ILMSRMarket.State.Trading) continue;
            (, uint8 reason,) = m.finalInfo();
            if (m.state() == ILMSRMarket.State.Resolved) ++resolved;
            else if (reason == uint8(ISettlementOracle.VoidReason.TIE_ZONE)) ++ties;
            else ++otherVoids;
        }
    }

    // ------------------------------------------------------------ the feed

    /// @dev A round of the current phase, written now.
    function write(uint256 dt, int256 answer) external {
        vm.warp(block.timestamp + bound(dt, 1, 45 minutes));
        _push(answer, block.timestamp);
    }

    /// @dev A round of the current phase written exactly at the bell, when the clock has not passed it.
    function writeAtBell(int256 answer) external {
        if (block.timestamp > bell) return;
        vm.warp(bell);
        _push(answer, bell);
        ++roundsAtBell;
    }

    /// @dev The aggregator of the phase before keeps writing after the switch.
    function writeOld(uint256 dt, int256 answer) external {
        uint16 cur = feed.phaseId();
        if (cur < 2) return;
        vm.warp(block.timestamp + bound(dt, 1, 45 minutes));
        uint64 n = feed.phaseAggregators(cur - 1).latestRound() + 1;
        int256 a = answerOf(answer);
        feed.setRound(_id(cur - 1, n), a, block.timestamp);
        rounds.push(Rnd(cur - 1, n, uint64(block.timestamp), a));
    }

    /// @dev A new, empty aggregator.
    function newAggregator() external {
        if (feed.phaseId() >= 4) return;
        _countSwitch();
        feed.addPhase();
    }

    /// @dev A new aggregator whose earliest round is written at one of: a minute before the bell, exactly at the bell,
    ///      one second after it, or now (an aggregator that ran before it was confirmed, so its earliest round can be
    ///      older than the switch).
    function switchAt(uint256 sel, int256 answer) external {
        if (feed.phaseId() >= 4) return;
        uint256 now_ = block.timestamp;
        uint256[4] memory at = [uint256(bell) - 60, bell, uint256(bell) + 1, now_];
        uint256 t = at[bound(sel, 0, 3)];
        if (t > now_) vm.warp(t);
        _countSwitch();
        feed.addPhase();
        _push(answer, t);
        if (t == bell) {
            ++roundsAtBell;
            ++switchesAtBell;
        }
    }

    /// @dev The current aggregator hides each round from this proxy for 0 to SETTLE_DELAY seconds after its write.
    function hide(uint256 cutoff) external {
        feed.setVisibilityDelay(uint64(bound(cutoff, 0, delay)));
    }

    /// @dev Reads through the proxy revert (one call in four) or work again.
    function proxyDown(uint256 x) external {
        feed.setRevertAll(x % 4 == 0);
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 0, 2 hours));
    }

    /// @dev To the second after the bell, the last second before settlement opens, or the earliest valid one. Only once
    ///      the bell has rung: the other warps jump over these seconds, and this one must not cut the time before it.
    function warpToTheOpening(uint256 sel) external {
        uint256[3] memory at = [uint256(bell) + 1, uint256(bell) + delay, uint256(bell) + delay + 1];
        uint256 t = at[bound(sel, 0, 2)];
        if (block.timestamp >= bell && t > block.timestamp) vm.warp(t);
    }

    function _push(int256 answer, uint256 at) internal {
        int256 a = answerOf(answer);
        uint80 id = feed.push(a, at);
        rounds.push(Rnd(uint16(id >> 64), uint64(id), uint64(at), a));
    }

    function _countSwitch() internal {
        uint16 cur = feed.phaseId();
        for (uint256 i = rounds.length; i > 0; --i) {
            Rnd memory r = rounds[i - 1];
            if (r.phase == cur) {
                if (r.updatedAt > bell) ++switchesAfterOldWroteAfterBell;
                return;
            }
        }
    }

    // ------------------------------------------------------------ the settler

    /// @dev Any round id of phases 0 to the current one plus one, by two callers from the same state.
    function settle(uint256 who, uint256 phase, uint256 n) external {
        uint16 p = uint16(bound(phase, 0, uint256(feed.phaseId()) + 1));
        uint64 r = uint64(bound(n, 0, rounds.length + 1));
        _tryAsTwo(_caller(who), _id(p, r));
    }

    /// @dev The close round as the model computes it now, by two callers from the same state.
    function settleTheCloseRound(uint256 who) external {
        _tryAsTwo(_caller(who), _expected());
    }

    /// @dev Every round the feed holds, plus round 0 and the next phase's opening round.
    function settleEvery(uint256 who) external {
        address caller = _caller(who);
        uint80 want = _expected();
        uint256 len = rounds.length;
        for (uint256 i; i < len; ++i) {
            _try(caller, _id(rounds[i].phase, rounds[i].n), want);
        }
        _try(caller, _id(feed.phaseId(), 0), want);
        _try(caller, _id(feed.phaseId() + 1, 1), want);
    }

    function expire() external {
        try so.voidExpired(token, day) {}
        catch (bytes memory e) {
            _check(e);
        }
        _snapshot();
    }

    function settleMarkets(uint256 from, uint256 to) external {
        try so.settleMarkets(token, day, bound(from, 0, 7), bound(to, 0, 7)) {}
        catch (bytes memory e) {
            _check(e);
        }
        _snapshot();
    }

    function _caller(uint256 who) internal pure returns (address a) {
        a = address(uint160(bound(who, 1, type(uint160).max)));
        if (a == VM_ADDRESS) a = OTHER;
    }

    /// @dev I18 at one block: the same hint from OTHER and from `caller`, each from the state before the call, ends the
    ///      same way (the same stored result, or the same revert).
    function _tryAsTwo(address caller, uint80 hint) internal {
        uint80 want = _expected();
        uint256 snap = vm.snapshotState();
        (bool okA, bytes32 a) = _try(OTHER, hint, want);
        vm.revertToStateAndDelete(snap);
        (bool okB, bytes32 b) = _try(caller, hint, want);
        if (okA != okB || a != b) callerDependent = true;
    }

    /// @dev One settleClose; `want` is the model's close round at this block.
    function _try(address caller, uint80 hint, uint80 want) internal returns (bool ok, bytes32 outcome) {
        bool wasFinal = so.closeResult(token, day).final_;
        bool open = !wasFinal && !feed.revertAll() && block.timestamp > bell + delay && block.timestamp <= bell + window;
        vm.prank(caller);
        try so.settleClose(token, day, hint) {
            ok = true;
            ++settled;
            ISettlementOracle.CloseResult memory r = so.closeResult(token, day);
            if (wasFinal || want == 0 || hint != want || r.roundId != want) wrongRound = true;
            else _checkData(r, want);
            if (uint16(hint >> 64) != feed.phaseId()) ++settledFromOldPhase;
            if (feed.phaseAggregators(uint16(hint >> 64)).visibilityDelay() != 0) ++settledBehindACutoff;
            outcome = keccak256(abi.encode(r));
        } catch (bytes memory e) {
            _check(e);
            if (open && want != 0 && hint == want) closeRoundRefused = true;
            outcome = keccak256(e);
        }
        _snapshot();
    }

    /// @dev The stored price8 and updatedAt are the hinted round's. updatedAt always; price8 is the answer whenever it
    ///      fits int64, void or not (spec §4.4), else 0 (BAD_PRICE). Checked on every settlement, guard voids included:
    ///      an answer that fails the jump guard (BAD_PRICE) is still stored.
    function _checkData(ISettlementOracle.CloseResult memory r, uint80 want) internal {
        Rnd memory w = _round(want);
        int256 p = w.answer > 0 && w.answer <= type(int64).max ? w.answer : int256(0);
        if (r.updatedAt != w.updatedAt || int256(r.price8) != p) wrongData = true;
        if (p == 0 && r.dayVoid == ISettlementOracle.VoidReason.NONE) wrongData = true; // an unusable answer settled
    }

    /// @dev The recorded round with this proxy id (the newest record, should a round be written twice).
    function _round(uint80 id) internal view returns (Rnd memory w) {
        for (uint256 i = rounds.length; i > 0; --i) {
            Rnd memory r = rounds[i - 1];
            if (_id(r.phase, r.n) == id) return r;
        }
    }

    /// @dev Spec §4.1 from the handler's record: in the newest phase p ∈ {P, P − 1} that holds a round written at or
    ///      before the bell, the last such round; 0 when none qualifies.
    function _expected() internal view returns (uint80 id) {
        uint16 cur = feed.phaseId();
        id = _lastAtOrBefore(cur);
        if (id == 0 && cur > 1) id = _lastAtOrBefore(cur - 1);
    }

    function _lastAtOrBefore(uint16 p) internal view returns (uint80 id) {
        for (uint256 i; i < rounds.length; ++i) {
            Rnd memory r = rounds[i];
            if (r.phase == p && r.updatedAt <= bell) id = _id(p, r.n);
        }
    }

    function _check(bytes memory e) internal {
        bytes4 sel;
        if (e.length >= 4) {
            assembly {
                sel := mload(add(e, 32))
            }
        }
        if (sel == 0x4e487b71) panicked = true; // Panic(uint256)
        if (!_expectedError(sel) && !(feed.revertAll() && keccak256(e) == PROXY_DOWN)) unexpected = true;
    }

    function _expectedError(bytes4 sel) internal pure returns (bool) {
        return sel == ISettlementOracle.TooEarly.selector || sel == ISettlementOracle.TooLate.selector
            || sel == ISettlementOracle.AlreadyFinal.selector || sel == ISettlementOracle.NotFinal.selector
            || sel == ISettlementOracle.BadRound.selector || sel == ISettlementOracle.PhaseMismatch.selector;
    }

    function _snapshot() internal {
        ISettlementOracle.CloseResult memory r = so.closeResult(token, day);
        if (!r.final_) return;
        bytes32 h = keccak256(abi.encode(r));
        if (!sawFinal) (sawFinal, finalHash) = (true, h);
        else if (h != finalHash) changed = true;
    }
}

contract SettlementOracleInvariantTest is SettlementFixture {
    OracleHandler internal h;
    address[] internal mk;

    function setUp() public override {
        super.setUp();
        mk = _listAndFund();
        vm.warp(FC - 2 hours);
        h = new OracleHandler(so, feed, address(nvda), FRI, FC);
        h.setDay(mk, NVDA_PRICE);
        targetContract(address(h));
    }

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 64
    /// forge-config: nightly.invariant.runs = 2000
    /// forge-config: nightly.invariant.depth = 200
    /// forge-config: release.invariant.runs = 10000
    /// forge-config: release.invariant.depth = 200
    function invariant_I8_finalNeverChanges() public view {
        assertFalse(h.changed(), "a final close result changed");
    }

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 64
    /// forge-config: nightly.invariant.runs = 2000
    /// forge-config: nightly.invariant.depth = 200
    /// forge-config: release.invariant.runs = 10000
    /// forge-config: release.invariant.depth = 200
    function invariant_I18_onlyTheCloseRoundSettles() public view {
        assertFalse(h.wrongRound(), "a settlement stored a round other than the close round");
        assertFalse(h.wrongData(), "a settlement stored a price8 or updatedAt other than the close round's");
        assertFalse(h.callerDependent(), "two callers from the same state got different outcomes");
        assertFalse(h.closeRoundRefused(), "the close round reverted inside the window");
    }

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 64
    /// forge-config: nightly.invariant.runs = 2000
    /// forge-config: nightly.invariant.depth = 200
    /// forge-config: release.invariant.runs = 10000
    /// forge-config: release.invariant.depth = 200
    function invariant_noPanic() public view {
        assertFalse(h.panicked(), "panic in an oracle call");
        assertFalse(h.unexpected(), "an oracle call reverted with an error outside its interface");
    }

    /// @dev I14: whatever happened, any caller can make every market final by closeTs + SETTLE_WINDOW plus one block.
    function afterInvariant() public {
        if (vm.envOr("LOG_ORACLE", false)) _log();
        uint64 deadline = FC + so.SETTLE_WINDOW() + 1;
        if (block.timestamp < deadline) vm.warp(deadline);
        if (!so.closeResult(address(nvda), FRI).final_) so.voidExpired(address(nvda), FRI);
        assertTrue(so.closeResult(address(nvda), FRI).final_, "the day is not final");
        so.settleMarkets(address(nvda), FRI, 0, mk.length);
        for (uint256 i; i < mk.length; ++i) {
            if (mk[i] != address(0)) {
                assertTrue(LMSRMarket(mk[i]).state() != ILMSRMarket.State.Trading, "a market is still trading");
            }
        }
    }

    function _log() internal {
        emit log_named_uint("settled", h.settled());
        emit log_named_uint("roundsAtBell", h.roundsAtBell());
        emit log_named_uint("switchesAtBell", h.switchesAtBell());
        emit log_named_uint("switchesAfterOldWroteAfterBell", h.switchesAfterOldWroteAfterBell());
        emit log_named_uint("settledFromOldPhase", h.settledFromOldPhase());
        emit log_named_uint("settledBehindACutoff", h.settledBehindACutoff());
    }

    /// The draw reaches every kind of ending: of 64 drawn values, each written as the last round before the bell and
    /// settled through the handler, a good share settles the day with a price, some markets resolve on both sides and
    /// some tie, and wild answers still void days.
    function test_handler_drawsResolvedTiedAndVoidedDays() public {
        uint256 priced;
        uint256 resolvedDays;
        uint256 tiedDays;
        uint256 snap = vm.snapshotState();
        for (int256 raw; raw < 64; ++raw) {
            h.warp(2 hours - 90);
            h.write(60, raw); // FC − 30
            h.warp(331); // the earliest valid second
            h.settleTheCloseRound(1);
            h.settleMarkets(0, 7);
            _assertClean();
            bool noVoid = so.closeResult(address(nvda), FRI).dayVoid == ISettlementOracle.VoidReason.NONE;
            (uint256 resolved, uint256 ties, uint256 otherVoids) = h.outcomes();
            assertEq(resolved + ties + otherVoids, 7, "every market is final");
            assertEq(otherVoids, noVoid ? 0 : 7, "a day void takes every market, a priced day only ties");
            vm.revertToState(snap);
            if (noVoid) ++priced;
            if (resolved != 0) ++resolvedDays;
            if (ties != 0) ++tiedDays;
        }
        assertGe(priced, 24, "about half of the answers settle the day with a price");
        assertLe(priced, 40, "and about half still void it");
        assertGe(resolvedDays, 20);
        assertGe(tiedDays, 6);
    }

    // ------------------------------------------------------------ the handler reaches the boundaries

    function _id(uint256 phase, uint256 n) internal pure returns (uint80) {
        return uint80((phase << 64) | n);
    }

    function _assertClean() internal view {
        assertFalse(h.changed() || h.wrongRound() || h.wrongData() || h.callerDependent() || h.closeRoundRefused());
        assertFalse(h.panicked() || h.unexpected());
        assertEq(h.settled(), 1);
    }

    /// The boundaries the random walk must be able to produce, each driven through the handler and settled by its
    /// exhaustive settler: a round exactly at the bell; an old phase that writes after the bell, then a switch whose
    /// earliest round is exactly at the bell; an old phase that writes after the bell, then an empty switch (the close
    /// round stays in the old phase); a round exactly at the bell that is hidden for SETTLE_DELAY.
    function test_handler_reachesTheBoundaries() public {
        uint256 snap = vm.snapshotState();
        h.writeAtBell(1e10);
        h.warp(301); // the earliest valid second
        h.settleEvery(1);
        _assertClean();
        assertEq(h.roundsAtBell(), 1);
        assertEq(so.closeResult(address(nvda), FRI).roundId, _id(1, 3));
        assertEq(so.closeResult(address(nvda), FRI).updatedAt, FC);
        vm.revertToState(snap);

        snap = vm.snapshotState();
        h.warp(2 hours - 90);
        h.write(60, 1e10); // FC − 30
        h.write(60, 1e10); // FC + 30, after the bell
        h.switchAt(1, 2e10); // phase 2's earliest round, exactly at the bell
        h.warp(300);
        h.settleEvery(2);
        _assertClean();
        assertEq(h.switchesAtBell(), 1);
        assertEq(h.switchesAfterOldWroteAfterBell(), 1);
        assertEq(so.closeResult(address(nvda), FRI).roundId, _id(2, 1));
        vm.revertToState(snap);

        snap = vm.snapshotState();
        h.warp(2 hours - 90);
        h.write(60, 1e10); // FC − 30
        h.write(60, 1e10); // FC + 30
        h.newAggregator();
        h.write(60, 2e10); // phase 2 starts after the bell
        h.warp(300);
        h.settleEvery(3);
        _assertClean();
        assertEq(h.settledFromOldPhase(), 1);
        assertEq(so.closeResult(address(nvda), FRI).roundId, _id(1, 3));
        vm.revertToState(snap);

        h.hide(300); // SETTLE_DELAY itself
        h.writeAtBell(1e10);
        h.warp(300);
        h.settleEvery(4); // C + 300: too early, whatever the hint
        assertEq(h.settled(), 0);
        (uint80 latest,,,,) = feed.latestRoundData();
        assertEq(latest, _id(1, 2), "still hidden at C + 300");
        h.warp(1);
        h.settleEvery(4);
        _assertClean();
        assertEq(h.settledBehindACutoff(), 1);
        assertEq(so.closeResult(address(nvda), FRI).roundId, _id(1, 3));
    }
}

/// @notice The same with markets of 4 USDG.
/// forge-config: default.invariant.runs = 64
/// forge-config: default.invariant.depth = 64
/// forge-config: nightly.invariant.runs = 5000
/// forge-config: nightly.invariant.depth = 200
/// forge-config: release.invariant.runs = 10000
/// forge-config: release.invariant.depth = 200
contract SettlementOracleInvariantSmallTest is SettlementOracleInvariantTest {
    constructor() {
        BUDGET = 4e6;
    }
}
