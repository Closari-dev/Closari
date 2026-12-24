// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {SettlementOracle} from "../src/SettlementOracle.sol";
import {IMarketFactory} from "../src/interfaces/IMarketFactory.sol";
import {ISettlementOracle} from "../src/interfaces/ISettlementOracle.sol";
import {IStockTokenAllowList} from "../src/interfaces/IStockTokenAllowList.sol";
import {SettlementOracleHarness} from "./harness/SettlementOracleHarness.sol";
import {MockProxy} from "./mocks/MockProxy.sol";
import {SettlementFixture} from "./utils/SettlementFixture.sol";

/// @notice settleClose and voidExpired (Chainlink settlement spec §4): the hint rules, the guards and their order,
///         finality, bounties and the listing snapshot. After `_listAndFund` the feed holds phase-1 rounds 1 and 2.
contract SettlementOracleCloseTest is SettlementFixture {
    int64 internal constant P = NVDA_PRICE;
    ISettlementOracle.VoidReason internal constant NONE = ISettlementOracle.VoidReason.NONE;

    function _id(uint256 phase, uint256 n) internal pure returns (uint80) {
        return uint80((phase << 64) | n);
    }

    function _void() internal view returns (uint8) {
        return uint8(_close().dayVoid);
    }

    function _expectSettleRevert(uint80 rid, bytes4 sel) internal {
        vm.prank(keeper);
        vm.expectRevert(sel);
        so.settleClose(address(nvda), FRI, rid);
    }

    // ------------------------------------------------------------ bounties

    function test_setBounties() public {
        vm.expectRevert(ISettlementOracle.NotTimelock.selector);
        so.setBounties(1, 1);
        vm.startPrank(timelock);
        vm.expectRevert(ISettlementOracle.BountyTooHigh.selector);
        so.setBounties(5e6 + 1, 0);
        vm.expectRevert(ISettlementOracle.BountyTooHigh.selector);
        so.setBounties(0, 5e6 + 1);
        vm.expectEmit(false, false, false, true, address(so));
        emit ISettlementOracle.BountiesSet(5e6, 2e6);
        so.setBounties(5e6, 2e6);
        vm.stopPrank();
        (uint96 c, uint96 b) = so.bounties();
        assertEq(c, 5e6);
        assertEq(b, 2e6);
    }

    function test_zeroBounty_creditsNothing() public {
        vm.prank(timelock);
        so.setBounties(0, 0);
        _listAndFund();
        uint256 calls = router.creditCalls();
        _closeAt(P);
        assertTrue(_close().final_);
        assertEq(router.creditCalls(), calls);
    }

    // ------------------------------------------------------------ timing and finality (§4.3)

    function test_timing_notListed_tooEarly_lastSecond_tooLate() public {
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(ISettlementOracle.NotListed.selector, address(nvda), MON));
        so.settleClose(address(nvda), MON, _id(1, 1));
        _listAndFund();
        uint80 rid = _roundAt(P, FC - 60);
        vm.warp(FC);
        _expectSettleRevert(rid, ISettlementOracle.TooEarly.selector); // the bell itself
        vm.warp(FC + 7_201);
        _expectSettleRevert(rid, ISettlementOracle.TooLate.selector);
        vm.warp(FC + 7_200);
        _settle(rid); // the last second of the window
        assertTrue(_close().final_);
    }

    /// §4.3, C31: settlement opens SETTLE_DELAY (300 s) after the bell; the earliest valid second is C + 301.
    function test_timing_opensSettleDelayAfterTheBell() public {
        _listAndFund();
        uint80 rid = _roundAt(P, FC - 60);
        uint64[3] memory early = [FC + 1, FC + 299, FC + 300];
        for (uint256 i; i < 3; ++i) {
            vm.warp(early[i]);
            _expectSettleRevert(rid, ISettlementOracle.TooEarly.selector);
        }
        assertEq(so.SETTLE_DELAY(), 300);
        assertEq(FS, FC + 301);
        vm.warp(FC + 301);
        _settle(rid);
        assertTrue(_close().final_);
        assertEq(_close().roundId, rid);
    }

    function test_settle_finalAtOnce_eventsAndBountyToTheCaller() public {
        _listAndFund();
        uint80 rid = _roundAt(P, FC - 60);
        vm.warp(FS);
        vm.expectEmit(true, true, false, true, address(so));
        emit ISettlementOracle.CloseSettled(address(nvda), FRI, rid, P, FC - 60, rid, NONE);
        vm.expectEmit(true, true, false, true, address(so));
        emit ISettlementOracle.DayFinal(address(nvda), FRI, P, NONE);
        _settleAs(bob, rid);
        ISettlementOracle.CloseResult memory r = _close();
        assertTrue(r.final_);
        assertEq(r.price8, P);
        assertEq(r.roundId, rid);
        assertEq(r.updatedAt, FC - 60);
        assertEq(uint8(r.dayVoid), uint8(NONE));
        assertEq(router.bounties(bob), 2e6, "the caller that made the day final");
        _expectSettleRevert(rid, ISettlementOracle.AlreadyFinal.selector);
    }

    function test_voidExpired() public {
        vm.expectRevert(abi.encodeWithSelector(ISettlementOracle.NotListed.selector, address(nvda), FRI));
        so.voidExpired(address(nvda), FRI);
        _listAndFund();
        uint80 rid = _roundAt(P, FC - 60);
        uint256 calls = router.creditCalls();
        vm.warp(FC + 7_200);
        vm.expectRevert(ISettlementOracle.TooEarly.selector);
        so.voidExpired(address(nvda), FRI);
        vm.warp(FC + 7_201);
        _expectSettleRevert(rid, ISettlementOracle.TooLate.selector);
        vm.expectEmit(true, true, false, true, address(so));
        emit ISettlementOracle.DayFinal(address(nvda), FRI, 0, ISettlementOracle.VoidReason.NO_PRICE);
        so.voidExpired(address(nvda), FRI);
        ISettlementOracle.CloseResult memory r = _close();
        assertTrue(r.final_);
        assertEq(uint8(r.dayVoid), uint8(ISettlementOracle.VoidReason.NO_PRICE));
        assertEq(r.roundId, 0);
        assertEq(r.price8, 0);
        assertEq(router.creditCalls(), calls, "voidExpired pays no bounty");
        vm.expectRevert(ISettlementOracle.AlreadyFinal.selector);
        so.voidExpired(address(nvda), FRI);
    }

    function test_voidExpired_refusedOnceSettled() public {
        _listAndFund();
        _closeAt(P);
        vm.warp(FC + 7_201);
        vm.expectRevert(ISettlementOracle.AlreadyFinal.selector);
        so.voidExpired(address(nvda), FRI);
    }

    // ------------------------------------------------------------ the hint, current phase (§4.2 step 2)

    function test_hint_middleRound_roundAfterTheBell_beyondTheLatest() public {
        _listAndFund();
        uint80 r3 = _roundAt(P, FC - 120);
        uint80 r4 = _roundAt(P + 1, FC - 60);
        uint80 r5 = _roundAt(P + 2, FC + 5); // written after the bell
        vm.warp(FS);
        _expectSettleRevert(r3, ISettlementOracle.BadRound.selector); // r4 is also at or before the bell
        _expectSettleRevert(r5, ISettlementOracle.BadRound.selector); // after the bell
        _expectSettleRevert(_id(1, 6), ISettlementOracle.BadRound.selector); // beyond the latest round
        _settle(r4); // its next round, r5, is after the bell
        assertEq(_close().price8, P + 1);
        assertEq(_close().roundId, r4);
    }

    function test_hint_roundZero_andPhaseZero() public {
        _listAndFund();
        _roundAt(P, FC - 60);
        vm.warp(FS);
        _expectSettleRevert(0, ISettlementOracle.BadRound.selector);
        _expectSettleRevert(_id(1, 0), ISettlementOracle.BadRound.selector);
        _expectSettleRevert(_id(0, 3), ISettlementOracle.PhaseMismatch.selector);
    }

    function test_hint_roundWrittenExactlyAtTheBell_counts() public {
        _listAndFund();
        uint80 rid = _roundAt(P, FC);
        vm.warp(FS);
        _settle(rid);
        assertEq(_close().updatedAt, FC);
    }

    /// I18 boundary (§4.2 step 2): the next round written exactly at the bell is the close round, so the hint before
    /// it is not.
    function test_hint_nextRoundExactlyAtTheBell_makesThePreviousOneBad() public {
        _listAndFund();
        uint80 r3 = _roundAt(P, FC - 60);
        uint80 r4 = _roundAt(P + 1, FC);
        vm.warp(FS);
        _expectSettleRevert(r3, ISettlementOracle.BadRound.selector);
        _settle(r4);
        assertEq(_close().roundId, r4);
        assertEq(_close().price8, P + 1);
    }

    /// §4.1: a round observed before the bell but written after it is not the close round.
    function test_hint_observedBeforeTheBell_writtenAfter_doesNotCount() public {
        _listAndFund();
        uint80 r3 = _roundAt(P, FC - 300);
        uint80 r4 = _id(1, 4);
        feed.setRoundFull(r4, P + 9, FC - 2, FC + 10);
        vm.warp(FS);
        _expectSettleRevert(r4, ISettlementOracle.BadRound.selector);
        _settle(r3);
        assertEq(_close().price8, P);
    }

    // ------------------------------------------------------------ the hint, phases (§4.2 steps 3 and 4)

    function test_hint_previousPhase_whenTheCurrentPhaseIsEmpty() public {
        _listAndFund();
        uint80 r3 = _roundAt(P, FC - 60);
        feed.addPhase(); // a new aggregator with no round yet
        vm.warp(FS);
        _expectSettleRevert(_id(1, 2), ISettlementOracle.BadRound.selector); // r3 is later and before the bell
        _expectSettleRevert(_id(2, 1), ISettlementOracle.BadRound.selector); // the current phase has no round
        _settle(r3); // round 4 of phase 1 was never written: the old aggregator answers zeros
        assertEq(_close().roundId, r3);
    }

    function test_hint_previousPhase_whenTheCurrentPhaseStartsAfterTheBell() public {
        _listAndFund();
        uint80 r3 = _roundAt(P, FC - 60);
        feed.setRound(_id(2, 1), P, FC + 100);
        vm.warp(FS);
        _expectSettleRevert(_id(2, 1), ISettlementOracle.BadRound.selector);
        _settle(r3);
        assertEq(_close().roundId, r3);
    }

    /// I18 boundary (§4.2 step 3): a new phase whose earliest round is written exactly at the bell holds a round at
    /// or before it, so the old phase cannot be hinted.
    function test_hint_newPhaseStartingExactlyAtTheBell_takesPrecedence() public {
        _listAndFund();
        uint80 r3 = _roundAt(P, FC - 60);
        uint80 first2 = _id(2, 1);
        feed.setRound(first2, P + 2, FC);
        vm.warp(FS);
        _expectSettleRevert(r3, ISettlementOracle.PhaseMismatch.selector);
        _settle(first2);
        assertEq(_close().roundId, first2);
        assertEq(_close().price8, P + 2);
    }

    /// I18 boundary (§4.2 step 3): the old aggregator keeps writing after the bell before the switch; its round after
    /// the hint exists but is after the bell, so the hint is the close round.
    function test_hint_oldPhaseWritesAfterTheBell_thenTheSwitch() public {
        _listAndFund();
        uint80 r3 = _roundAt(P, FC - 60);
        _roundAt(P + 5, FC + 50);
        feed.setRound(_id(2, 1), P + 9, FC + 100);
        vm.warp(FS);
        _settle(r3);
        assertEq(_close().roundId, r3);
        assertEq(_close().price8, P);
    }

    function test_hint_previousPhase_refusedWhenTheCurrentPhaseHasARoundBeforeTheBell() public {
        _listAndFund();
        uint80 r3 = _roundAt(P, FC - 120);
        uint80 first2 = _id(2, 1);
        feed.setRound(first2, P + 3, FC - 30); // the aggregator changed before the bell
        vm.warp(FS);
        _expectSettleRevert(r3, ISettlementOracle.PhaseMismatch.selector);
        _settle(first2);
        assertEq(_close().price8, P + 3);
    }

    function test_hint_olderPhase_phaseMismatch_andNothingQualifies_thenTheDayExpires() public {
        _listAndFund();
        uint80 r3 = _roundAt(P, FC - 60);
        feed.setRound(_id(2, 1), P, FC + 100);
        feed.setRound(_id(3, 1), P, FC + 200); // two aggregator changes after the bell
        vm.warp(FS);
        _expectSettleRevert(r3, ISettlementOracle.PhaseMismatch.selector);
        _expectSettleRevert(_id(2, 1), ISettlementOracle.BadRound.selector);
        _expectSettleRevert(_id(3, 1), ISettlementOracle.BadRound.selector);
        vm.warp(FC + 7_201);
        so.voidExpired(address(nvda), FRI);
        assertEq(_void(), uint8(ISettlementOracle.VoidReason.NO_PRICE));
    }

    function test_hint_oldPhaseNextRound_aRevertingAggregatorMeansAbsent() public {
        _listAndFund();
        uint80 r3 = _roundAt(P, FC - 60);
        feed.setRevertOnMissing(true); // phase 1 behaves like an older aggregator
        feed.setRound(_id(2, 1), P, FC + 100);
        vm.warp(FS);
        _settle(r3);
        assertTrue(_close().final_);
        assertEq(_close().roundId, r3);
    }

    /// The same with the old aggregator switched to reverting after the phase change, through its own setter (the
    /// proxy's setRevertOnMissing reaches only the current phase); a wrong hint still fails on the round after it.
    function test_hint_oldPhaseRevertsOnMissing_afterThePhaseChange() public {
        _listAndFund();
        uint80 r3 = _roundAt(P, FC - 120);
        uint80 r4 = _roundAt(P, FC - 60);
        feed.setRound(_id(2, 1), P, FC + 100);
        feed.phaseAggregators(1).setRevertOnMissing(true);
        vm.warp(FS);
        _expectSettleRevert(r3, ISettlementOracle.BadRound.selector); // round 4 exists and is before the bell
        _settle(r4); // round 5 of phase 1 reverts: absent
        assertEq(_close().roundId, r4);
    }

    function test_hint_oldPhaseNextRoundBeforeTheBell_isBadRound() public {
        _listAndFund();
        uint80 r3 = _roundAt(P, FC - 120);
        uint80 r4 = _roundAt(P, FC - 60);
        feed.setRound(_id(2, 1), P, FC + 100);
        vm.warp(FS);
        _expectSettleRevert(r3, ISettlementOracle.BadRound.selector);
        _settle(r4);
        assertEq(_close().roundId, r4);
    }

    function test_revertingProxy_revertsTheCall_thenTheDayExpires() public {
        _listAndFund();
        uint80 rid = _roundAt(P, FC - 60);
        feed.setRevertAll(true);
        vm.warp(FS);
        vm.prank(keeper);
        vm.expectRevert(bytes("proxy disabled"));
        so.settleClose(address(nvda), FRI, rid);
        vm.warp(FC + 7_201);
        so.voidExpired(address(nvda), FRI);
        assertEq(_void(), uint8(ISettlementOracle.VoidReason.NO_PRICE));
    }

    /// @dev Starving the old-phase read can never fake "absent": across a sweep of gas limits a wrong hint never lands
    ///      (it reverts ClGasTooLow, BadRound or out of gas); the right hint lands with enough gas.
    function test_hint_gasStarvation_neverFakesAnAbsentRound() public {
        _listAndFund();
        uint80 wrong = _roundAt(P, FC - 120);
        uint80 right = _roundAt(P, FC - 60);
        feed.setRound(_id(2, 1), P, FC + 100);
        vm.warp(FS);
        bool sawGuard;
        for (uint256 g = 40_000; g <= 700_000; g += 3_000) {
            uint256 snap = vm.snapshotState();
            vm.prank(keeper);
            try so.settleClose{gas: g}(address(nvda), FRI, wrong) {
                assertTrue(false, "a starved read let a wrong round through");
            } catch (bytes memory err) {
                if (err.length >= 4 && bytes4(err) == SettlementOracle.ClGasTooLow.selector) sawGuard = true;
            }
            vm.revertToState(snap);
        }
        assertTrue(sawGuard, "the guard fires for a starved call");
        _settle(right);
        assertEq(_close().roundId, right);
    }

    // ------------------------------------------------------------ a feed that hides new rounds (§4.1, C31)

    /// Behind a proxy that its aggregator treats as the SVR proxy, with a 300 s cutoff: right after the bell the close
    /// round is still hidden and the round before it looks like the latest, so a call then would settle the wrong one.
    /// At the earliest valid second every round written at or before the bell is visible, and only the true one settles.
    function test_visibility_closeRoundHiddenAtTheBell_isVisibleWhenSettlementOpens() public {
        _listAndFund();
        uint80 before = _roundAt(P, FC - 600);
        uint80 closeRound = _roundAt(P + 1, FC);
        feed.setVisibilityDelay(300);
        vm.warp(FC + 1);
        (uint80 latest,,,,) = feed.latestRoundData();
        assertEq(latest, before, "right after the bell the proxy still shows the round before the close round");
        _expectSettleRevert(before, ISettlementOracle.TooEarly.selector);
        vm.warp(FC + 301);
        _expectSettleRevert(before, ISettlementOracle.BadRound.selector);
        _settle(closeRound);
        assertEq(_close().roundId, closeRound);
        assertEq(_close().price8, P + 1);
    }

    /// The same behind a new aggregator: its only round before the bell is hidden at the bell, so its phase looks empty
    /// and the last round of the phase before it would pass.
    function test_visibility_newPhaseHiddenAtTheBell_isVisibleWhenSettlementOpens() public {
        _listAndFund();
        uint80 old = _roundAt(P, FC - 600);
        uint80 closeRound = _id(2, 1);
        feed.setRound(closeRound, P + 1, FC - 30);
        feed.setVisibilityDelay(300);
        vm.warp(FC + 1);
        (uint80 latest,,,,) = feed.latestRoundData();
        assertEq(latest, _id(2, 0), "right after the bell the new phase looks empty");
        _expectSettleRevert(old, ISettlementOracle.TooEarly.selector);
        vm.warp(FC + 301);
        _expectSettleRevert(old, ISettlementOracle.PhaseMismatch.selector);
        _settle(closeRound);
        assertEq(_close().roundId, closeRound);
        assertEq(_close().price8, P + 1);
    }

    /// The documented limit, not desired behaviour (spec §4.1, security/triage.md): with a cutoff above SETTLE_DELAY the
    /// close round is still hidden at the earliest valid second, so the round before it settles. The contract cannot
    /// see this; the feed check (D10) and the phase-change alert are what would show such a proxy.
    function test_visibility_documentedLimit_cutoffAboveSettleDelay_settlesTheRoundBefore() public {
        _listAndFund();
        uint80 before = _roundAt(P, FC - 600);
        uint80 closeRound = _roundAt(P + 1, FC);
        feed.setVisibilityDelay(301);
        vm.warp(FC + 301);
        _expectSettleRevert(closeRound, ISettlementOracle.BadRound.selector); // hidden: beyond the latest round shown
        _settle(before);
        assertEq(_close().roundId, before);
        vm.warp(FC + 302);
        (uint80 latest,,,,) = feed.latestRoundData();
        assertEq(latest, closeRound, "visible one second too late");
    }

    // ------------------------------------------------------------ guards (§4.4)

    function test_guard_corporateAction_multiplierChanged_storesTheAnswer() public {
        _listAndFund();
        nvda.setMultiplier(2e18);
        _closeAt(P);
        assertEq(_void(), uint8(ISettlementOracle.VoidReason.CORP_ACTION));
        assertEq(_close().price8, P, "the answer is stored, void or not");
    }

    function test_guard_corporateAction_scheduledWindow() public {
        _listAndFund();
        uint256 snap = vm.snapshotState();
        nvda.schedule(2e18, FC + 3_600); // inside [createdTs, closeTs + CA_AFTER]
        _closeAt(P);
        assertEq(_void(), uint8(ISettlementOracle.VoidReason.CORP_ACTION));
        vm.revertToState(snap);
        nvda.schedule(2e18, FC + 3_601); // after the window
        _closeAt(P);
        assertEq(_void(), uint8(NONE));
    }

    function test_guard_oraclePaused_atTheSettlingCall_stillPaysTheBounty() public {
        _listAndFund();
        nvda.setOraclePaused(true);
        _closeAt(P);
        assertEq(_void(), uint8(ISettlementOracle.VoidReason.ORACLE_PAUSED));
        assertEq(router.bounties(keeper), 2e6, "a guard void makes the day final too");
    }

    function test_guard_badPrice_zeroNegativeOrAboveInt64() public {
        _listAndFund();
        int256[3] memory bad = [int256(0), int256(-1), int256(type(int64).max) + 1];
        for (uint256 i; i < 3; ++i) {
            uint256 snap = vm.snapshotState();
            _closeAt(bad[i]);
            assertEq(_void(), uint8(ISettlementOracle.VoidReason.BAD_PRICE));
            assertEq(_close().price8, 0);
            vm.revertToState(snap);
        }
    }

    /// A consistent feed: FRI is listed from a round written `age` before the bell, and the feed writes nothing more
    /// before the bell, so that round is also the close round.
    function _closeFromListingRoundOfAge(uint256 age) internal {
        uint80 rid = _listAndFundFromRoundAt(P, FC - age);
        vm.warp(FS);
        _settle(rid);
        assertEq(_close().roundId, rid);
    }

    function test_guard_stale_boundary() public {
        uint256 snap = vm.snapshotState();
        _closeFromListingRoundOfAge(87_300);
        assertEq(_void(), uint8(NONE), "exactly CL_STALE_MAX old is usable");
        vm.revertToState(snap);
        _closeFromListingRoundOfAge(87_301);
        assertEq(_void(), uint8(ISettlementOracle.VoidReason.STALE));
        assertEq(_close().price8, P);
    }

    function test_guard_jump_inclusiveFactorOfTwo() public {
        _listAndFund(); // refPrice8 = P
        int256[4] memory s = [int256(P) * 2, int256(P) * 2 + 1, int256(P) / 2, int256(P) / 2 - 1];
        uint8[4] memory want = [uint8(0), 8, 0, 8];
        for (uint256 i; i < 4; ++i) {
            uint256 snap = vm.snapshotState();
            _closeAt(s[i]);
            assertEq(_void(), want[i]);
            vm.revertToState(snap);
        }
    }

    function test_guard_jump_catchesAMisScaledAggregator() public {
        _listAndFund();
        _closeAt(int256(P) * 100_000_000); // about 1e8 too large, as at a new aggregator's launch
        assertEq(_void(), uint8(ISettlementOracle.VoidReason.BAD_PRICE));
    }

    /// Guards 1 and 2 before 4, end to end on a consistent feed (a stale close round that is the listing's round).
    function test_guard_order_endToEnd() public {
        uint80 rid = _listAndFundFromRoundAt(P, FC - 87_301);
        vm.warp(FS);
        uint256 snap = vm.snapshotState();
        nvda.setMultiplier(2e18);
        nvda.setOraclePaused(true);
        _settle(rid);
        assertEq(_void(), uint8(ISettlementOracle.VoidReason.CORP_ACTION), "1 before 2");
        vm.revertToState(snap);
        snap = vm.snapshotState();
        nvda.setOraclePaused(true);
        _settle(rid);
        assertEq(_void(), uint8(ISettlementOracle.VoidReason.ORACLE_PAUSED), "2 before 4");
        vm.revertToState(snap);
        _settle(rid);
        assertEq(_void(), uint8(ISettlementOracle.VoidReason.STALE), "4");
    }

    /// The whole order through the harness, on the listed day's snapshot. Guard 3 or 5 together with 4 cannot be built
    /// from a consistent one-phase feed: a stale close round is older than the listing, so it is the listing's own
    /// reference round (positive, on scale, equal to refPrice8).
    function test_guard_order_allPairs() public {
        _listAndFund();
        IMarketFactory.DayInfo memory d = factory.dayInfo(address(nvda), FRI);
        SettlementOracleHarness h = new SettlementOracleHarness();
        uint256 old = FC - 90_000;
        uint256 snap = vm.snapshotState();
        nvda.setMultiplier(2e18);
        nvda.setOraclePaused(true);
        assertEq(h.guards(address(nvda), d, 0, old), uint8(ISettlementOracle.VoidReason.CORP_ACTION), "1 before 2");
        vm.revertToState(snap);
        nvda.setOraclePaused(true);
        assertEq(h.guards(address(nvda), d, 0, old), uint8(ISettlementOracle.VoidReason.ORACLE_PAUSED), "2 before 3");
        vm.revertToState(snap);
        assertEq(h.guards(address(nvda), d, 0, old), uint8(ISettlementOracle.VoidReason.BAD_PRICE), "3 before 4");
        assertEq(
            h.guards(address(nvda), d, int256(P) * 3, old), uint8(ISettlementOracle.VoidReason.STALE), "4 before 5"
        );
        assertEq(h.guards(address(nvda), d, int256(P) * 3, FC - 60), uint8(ISettlementOracle.VoidReason.BAD_PRICE), "5");
        assertEq(h.guards(address(nvda), d, P, FC - 60), uint8(NONE));
    }

    // ------------------------------------------------------------ the listing snapshot (I17) and units (I11)

    function test_snapshot_bindsTheListedFeed_notTheLiveAllowList() public {
        _listAndFund();
        MockProxy other = new MockProxy(8, "RHNVDA / USD");
        other.push(int256(P) * 3, block.timestamp);
        IStockTokenAllowList.Asset memory a = _asset(true, BUDGET);
        a.clFeed = address(other);
        vm.prank(timelock);
        allowList.setAsset(address(nvda), a);
        _closeAt(P); // the round is written to the snapshotted feed
        assertEq(_close().price8, P);
        assertEq(_void(), uint8(NONE));
    }

    function test_answerIsTokenTerms_neverMultiplied() public {
        nvda.setMultiplier(2e18); // before listing: the snapshot is 2e18
        _listAndFund();
        _closeAt(P + 7);
        assertEq(_close().price8, P + 7, "I11: the answer is stored as the feed wrote it");
        assertEq(_void(), uint8(NONE));
    }
}

/// @notice The same with markets of 4 USDG.
contract SettlementOracleCloseSmallTest is SettlementOracleCloseTest {
    constructor() {
        BUDGET = 4e6;
    }
}
