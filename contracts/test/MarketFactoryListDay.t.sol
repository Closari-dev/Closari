// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {MarketFactory} from "../src/MarketFactory.sol";
import {IExchangeCalendar} from "../src/interfaces/IExchangeCalendar.sol";
import {ILMSRMarket} from "../src/interfaces/ILMSRMarket.sol";
import {IMarketFactory} from "../src/interfaces/IMarketFactory.sol";
import {ISettlementOracle} from "../src/interfaces/ISettlementOracle.sol";
import {IStockTokenAllowList} from "../src/interfaces/IStockTokenAllowList.sol";
import {PriorMath} from "../src/lib/PriorMath.sol";
import {StrikeMath} from "../src/lib/StrikeMath.sol";
import {MockMarket} from "./mocks/MockMarket.sol";
import {MockProxy} from "./mocks/MockProxy.sol";
import {Fixture} from "./utils/Fixture.sol";
import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";

contract MarketFactoryListDayTest is Fixture {
    // ---------- success ----------

    function test_firstListing_createsSevenConfiguredMarkets() public {
        vm.warp(FRI_OPEN - 3 hours);
        address[] memory expected = new address[](7);
        for (uint256 i; i < 7; ++i) {
            expected[i] = factory.predictMarket(address(nvda), FRI, i);
        }
        uint80 rid = _post(NVDA_PRICE);
        vm.expectEmit(true, true, false, true);
        emit IMarketFactory.DayListed(address(nvda), FRI, NVDA_PRICE, rid, 1e18, expected);
        address[] memory m = _list(FRI);

        assertEq(m.length, 7);
        for (uint256 i; i < 7; ++i) {
            assertEq(m[i], expected[i]);
            assertTrue(factory.isMarket(m[i]));
            assertEq(pool.allocated(m[i]), BUDGET);
            assertTrue(MockMarket(m[i]).initialized());
            assertEq(MockMarket(m[i]).pool(), address(pool));
            assertEq(MockMarket(m[i]).staking(), staking);
        }
        assertEq(router.bounties(lister), 1e6);
        assertTrue(factory.hasMarkets(FRI));

        ILMSRMarket.Config memory above = MockMarket(m[3]).config();
        assertEq(uint8(above.kind), uint8(IMarketFactory.Kind.ABOVE));
        assertEq(above.n, 2);
        assertEq(above.edges.length, 1);
        assertEq(above.edges[0], 19_100_000_000); // +1.5% of $188.12 → $191.00
        assertEq(above.openTs, FRI_OPEN);
        assertEq(above.closeTs, FRI_CLOSE);
        assertEq(above.haltTs, FRI_OPEN, "trading ends when the session opens (M9 H1)");
        assertEq(above.createdTs, block.timestamp);
        assertEq(above.multiplierSnapshot, 1e18);
        assertEq(above.budget, BUDGET);
        assertEq(above.bWad, PriorMath.liquidity(above.budget, above.priorWad) * 1e12);

        ILMSRMarket.Config memory range = MockMarket(m[6]).config();
        assertEq(uint8(range.kind), uint8(IMarketFactory.Kind.RANGE));
        assertEq(range.n, 3);
        assertEq(range.edges[0], 18_550_000_000);
        assertEq(range.edges[1], 19_100_000_000);
        assertEq(range.bWad, PriorMath.liquidity(range.budget, range.priorWad) * 1e12);

        IMarketFactory.DayInfo memory info = factory.dayInfo(address(nvda), FRI);
        assertEq(info.clFeed, address(feed));
        assertEq(info.tieBandBps, BAND);
        assertEq(info.refRoundId, rid);
        assertEq(info.refPrice8, NVDA_PRICE);
        assertEq(info.markets.length, 7);
        assertEq(factory.marketsOf(address(nvda), FRI)[6], m[6]);
    }

    function test_budgetBound_worstCaseLossWithinBudget() public {
        address[] memory m = _listFri();
        for (uint256 i; i < m.length; ++i) {
            if (m[i] == address(0)) continue;
            ILMSRMarket.Config memory c = MockMarket(m[i]).config();
            uint256 pMin = type(uint256).max;
            for (uint256 j; j < c.n; ++j) {
                if (c.priorWad[j] < pMin) pMin = c.priorWad[j];
            }
            uint256 lnInv = uint256(FixedPointMathLib.lnWad(int256(1e36 / pMin)));
            assertLe((c.bWad / 1e12) * lnInv / 1e18, c.budget);
        }
    }

    /// I11: the feed answers in token terms; the reference is never multiplied.
    function test_reference_isNeverMultiplied() public {
        nvda.setMultiplier(1_000_775_159_164_630_595);
        _listFri();
        assertEq(factory.dayInfo(address(nvda), FRI).refPrice8, NVDA_PRICE);
        assertEq(factory.dayInfo(address(nvda), FRI).multiplierSnapshot, 1_000_775_159_164_630_595);
    }

    function test_reference_readsTheCurrentPhase() public {
        vm.warp(FRI_OPEN - 3 hours);
        uint80 first2 = uint80((uint256(2) << 64) | 1);
        feed.setRound(first2, 19_000_000_000, block.timestamp); // a new aggregator took over
        _list(FRI);
        assertEq(factory.dayInfo(address(nvda), FRI).refRoundId, first2);
        assertEq(factory.dayInfo(address(nvda), FRI).refPrice8, 19_000_000_000);
    }

    function test_listingBoundary_lastAllowedSecond() public {
        vm.warp(FRI_OPEN - 3_601);
        _listAt(FRI, NVDA_PRICE);
        assertTrue(factory.hasMarkets(FRI));
    }

    function test_caScheduledAfterWindow_isAllowed() public {
        nvda.schedule(1.01e18, FRI_CLOSE + 3601);
        _listFri();
        assertTrue(factory.hasMarkets(FRI));
    }

    // ---------- the reference and the day directly before (spec §8, C15, C32) ----------

    function _assertMonReference(int64 ref8, uint80 rid) internal view {
        IMarketFactory.DayInfo memory mon = factory.dayInfo(address(nvda), MON);
        assertEq(mon.refPrice8, ref8);
        assertEq(mon.refRoundId, rid);
        assertEq(mon.multiplierSnapshot, nvda.uiMultiplier());
    }

    /// The reference is the feed's latest round, not the close of the day before: the token has traded since. A close
    /// is a token price, which a split does not move, so the multiplier plays no part.
    function test_reference_isTheLatestRound_whateverTheMultiplierDid() public {
        _listFri();
        _finalClose(FRI, 19_000_000_000, ISettlementOracle.VoidReason.NONE);
        vm.warp(MON_OPEN - 3 hours);
        _post(18_700_000_000); // an older round
        uint80 rid = _post(18_900_000_000);
        // unchanged, one wei, a dividend, 10:1, 1:10
        uint256[5] memory next = [uint256(1e18), 1e18 + 1, 1.01e18, 10e18, 0.1e18];
        for (uint256 i; i < next.length; ++i) {
            uint256 snap = vm.snapshotState();
            nvda.setMultiplier(next[i]);
            _list(MON);
            _assertMonReference(18_900_000_000, rid);
            vm.revertToState(snap);
        }
    }

    /// The close of the day before bounds the feed's answer: at least half of it and at most twice, both inclusive, for
    /// an even and an odd close.
    function test_previousClose_boundsTheAnswer_byAFactorOfTwo() public {
        _listFri();
        vm.warp(MON_OPEN - 3 hours);
        uint256 snap = vm.snapshotState();
        int64[2] memory close = [int64(19_000_000_000), 19_000_000_001];
        for (uint256 k; k < 2; ++k) {
            int64 half = close[k] / 2 + close[k] % 2;
            int64[2] memory good = [half, close[k] * 2];
            int64[2] memory bad = [half - 1, close[k] * 2 + 1];
            for (uint256 i; i < 2; ++i) {
                _finalClose(FRI, close[k], ISettlementOracle.VoidReason.NONE);
                _post(bad[i]);
                vm.expectRevert(IMarketFactory.BadReferencePrice.selector);
                factory.listDay(address(nvda), MON);
                uint80 rid = _post(good[i]);
                _list(MON);
                _assertMonReference(good[i], rid);
                vm.revertToState(snap);
            }
        }
    }

    /// A void day stores the price it saw, and the day before it may have a good close: neither bounds the feed's
    /// answer. Every reason the oracle gives a day, and a close without a price; the feed is at three times both.
    function test_voidedPreviousDay_boundsNothing() public {
        _thuClosedAt(18_000_000_000);
        _listAt(FRI, 18_000_000_000);
        vm.warp(MON_OPEN - 3 hours);
        uint80 rid = _post(54_000_000_000);
        ISettlementOracle.VoidReason[6] memory v = [
            ISettlementOracle.VoidReason.CORP_ACTION,
            ISettlementOracle.VoidReason.ORACLE_PAUSED,
            ISettlementOracle.VoidReason.NO_PRICE,
            ISettlementOracle.VoidReason.BAD_PRICE,
            ISettlementOracle.VoidReason.STALE,
            ISettlementOracle.VoidReason.NONE
        ];
        for (uint256 i; i < v.length; ++i) {
            uint256 snap = vm.snapshotState();
            _finalClose(FRI, v[i] == ISettlementOracle.VoidReason.NONE ? int64(0) : int64(18_000_000_000), v[i]);
            _list(MON);
            _assertMonReference(54_000_000_000, rid);
            vm.revertToState(snap);
        }
    }

    /// A real move beyond a factor of 2 between a close and the listing costs one day: MON cannot be listed, and TUE,
    /// whose day before was not listed, lists at the new price.
    function test_moveBeyondTwo_beforeTheListing_costsOneDay() public {
        _listFri();
        _finalClose(FRI, NVDA_PRICE, ISettlementOracle.VoidReason.NONE);
        vm.warp(MON_OPEN - 3 hours);
        _post(NVDA_PRICE * 3);
        vm.expectRevert(IMarketFactory.BadReferencePrice.selector);
        factory.listDay(address(nvda), MON);
        vm.warp(MON_CLOSE);
        uint80 rid = _post(NVDA_PRICE * 3);
        _list(TUE);
        assertEq(factory.dayInfo(address(nvda), TUE).refPrice8, NVDA_PRICE * 3);
        assertEq(factory.dayInfo(address(nvda), TUE).refRoundId, rid);
    }

    /// A good close does not stand in for a feed that has not written: the listing waits for the next round.
    function test_finalPreviousClose_staleFeed_waitsForARound() public {
        _listFri(); // the feed's last round: FRI_OPEN - 3 hours
        _finalClose(FRI, NVDA_PRICE, ISettlementOracle.VoidReason.NONE);
        vm.warp(MON_OPEN - 3 hours);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.ReferenceStale.selector, uint256(FRI_OPEN - 3 hours)));
        factory.listDay(address(nvda), MON);
        uint80 rid = _post(18_900_000_000);
        _list(MON);
        _assertMonReference(18_900_000_000, rid);
    }

    /// Only the trading day directly before must be final. An older listed day that nobody finished does not block.
    function test_olderDayNotFinal_doesNotBlock() public {
        vm.warp(THU_OPEN - 3 hours);
        _listAt(THU, NVDA_PRICE); // never final
        vm.warp(FRI_OPEN - 3 hours);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.PreviousDayNotFinal.selector, address(nvda), THU));
        factory.listDay(address(nvda), FRI);
        vm.warp(MON_OPEN - 3 hours);
        uint80 rid = _post(18_900_000_000);
        _list(MON); // FRI was not listed
        _assertMonReference(18_900_000_000, rid);
    }

    // ---------- the guards on the round (spec §8) ----------

    function _expectListRevert(bytes memory err) internal {
        vm.expectRevert(err);
        factory.listDay(address(nvda), FRI);
    }

    function test_reference_badPrice_zeroNegativeAboveInt64() public {
        vm.warp(FRI_OPEN - 3 hours);
        int256[3] memory bad = [int256(0), int256(-1), int256(type(int64).max) + 1];
        for (uint256 i; i < 3; ++i) {
            feed.push(bad[i], block.timestamp);
            _expectListRevert(abi.encodeWithSelector(IMarketFactory.BadReferencePrice.selector));
        }
    }

    function test_reference_staleOrFromTheFuture() public {
        vm.warp(FRI_OPEN - 3 hours);
        uint256 old = block.timestamp - 87_301;
        feed.push(NVDA_PRICE, old);
        _expectListRevert(abi.encodeWithSelector(IMarketFactory.ReferenceStale.selector, old));
        uint256 ahead = block.timestamp + 1;
        feed.push(NVDA_PRICE, ahead);
        _expectListRevert(abi.encodeWithSelector(IMarketFactory.ReferenceStale.selector, ahead));
    }

    function test_reference_scaleGuard() public {
        vm.warp(FRI_OPEN - 3 hours);
        feed.push(20 * int256(uint256(TICK)) - 1, block.timestamp); // just under $10
        _expectListRevert(abi.encodeWithSelector(IMarketFactory.BadReferencePrice.selector));
        feed.push(1_000_000 * int256(uint256(TICK)) + 1, block.timestamp); // just over $500,000
        _expectListRevert(abi.encodeWithSelector(IMarketFactory.BadReferencePrice.selector));
    }

    function test_reference_inclusiveBoundariesList() public {
        vm.warp(FRI_OPEN - 3 hours);
        int256[3] memory price = [20 * int256(uint256(TICK)), 1_000_000 * int256(uint256(TICK)), int256(NVDA_PRICE)];
        uint256[3] memory at = [block.timestamp, block.timestamp, block.timestamp - 87_300];
        for (uint256 i; i < 3; ++i) {
            uint256 snap = vm.snapshotState();
            feed.push(price[i], at[i]);
            _list(FRI);
            assertEq(factory.dayInfo(address(nvda), FRI).refPrice8, price[i]);
            vm.revertToState(snap);
        }
    }

    // ---------- partial listings ----------

    function test_poolRefusal_skipsOnlyThatMarket() public {
        address skipped = factory.predictMarket(address(nvda), FRI, 2);
        pool.setRefuseMarket(skipped, true);
        vm.warp(FRI_OPEN - 3 hours);
        _post(NVDA_PRICE);
        vm.expectEmit(true, true, false, true);
        emit IMarketFactory.MarketSkipped(address(nvda), FRI, 2, 3);
        address[] memory m = _list(FRI);
        assertEq(m[2], address(0));
        assertFalse(factory.isMarket(skipped));
        assertEq(skipped.code.length, 0);
        for (uint256 i; i < 7; ++i) {
            if (i != 2) assertTrue(m[i] != address(0));
        }
    }

    function test_poolOutOfGas_revertsInsteadOfSkipping() public {
        pool.setBurnGas(true);
        vm.warp(FRI_OPEN - 3 hours);
        _post(NVDA_PRICE);
        vm.prank(lister);
        vm.expectRevert(IMarketFactory.AllocationFailed.selector);
        factory.listDay{gas: 3_000_000}(address(nvda), FRI);
    }

    function test_budgetOutOfRange_revertsNoMarketsOpened() public {
        _setNvda(true, 5e5); // 0.50 USDG → b is at most 0.72 share < B_MIN
        vm.warp(FRI_OPEN - 3 hours);
        _post(NVDA_PRICE);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.NoMarketsOpened.selector, address(nvda), FRI));
        _list(FRI);
        assertFalse(factory.hasMarkets(FRI));
        assertEq(factory.dayInfo(address(nvda), FRI).createdTs, 0);
        assertEq(pool.allocateCalls(), 0);
        assertEq(router.creditCalls(), 0);
    }

    function test_allPoolRefusals_revertNoMarketsOpened() public {
        pool.setRefuseAll(true);
        vm.warp(FRI_OPEN - 3 hours);
        _post(NVDA_PRICE);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.NoMarketsOpened.selector, address(nvda), FRI));
        _list(FRI);
        assertEq(router.creditCalls(), 0);
        assertFalse(factory.hasMarkets(FRI));

        pool.setRefuseAll(false);
        address[] memory m = _list(FRI); // the day stays listable
        assertEq(m.length, 7);
        assertTrue(factory.hasMarkets(FRI));
        assertEq(router.creditCalls(), 1);
    }

    function test_collapsedStrikes_andSingleEdgeRange() public {
        vm.warp(FRI_OPEN - 3 hours);
        address[] memory m = _listAt(FRI, 1_000_000_000); // 20 ticks, the lowest price that lists
        for (uint256 i; i < 6; ++i) {
            // -5%, -1.5% and +3% give $9.50, $10.00 and $10.50; the strike after each rounds to the same price
            assertEq(m[i] != address(0), i % 2 == 0);
        }
        ILMSRMarket.Config memory range = MockMarket(m[6]).config();
        assertEq(range.n, 2, "both edges round to $10.00");
        assertEq(range.edges[0], 1_000_000_000);
    }

    function test_noEdges_skipsRangeKeepsAbove() public {
        int16[] memory s = new int16[](1);
        s[0] = 9_000;
        int16[] memory e = new int16[](2);
        (e[0], e[1]) = (-9_950, -9_900);
        vm.prank(timelock);
        factory.setTemplate(s, e);
        vm.warp(FRI_OPEN - 3 hours);
        _post(1_000_000_000); // $10.00: the +90% strike is $19.00, both edges round to 0
        vm.expectEmit(true, true, false, true);
        emit IMarketFactory.MarketSkipped(address(nvda), FRI, 1, 4);
        address[] memory m = _list(FRI);
        assertEq(MockMarket(m[0]).config().edges[0], 1_900_000_000);
        assertEq(m[1], address(0));
    }

    function test_everyMarketSkipped_revertsNoMarketsOpened() public {
        int16[] memory bps = new int16[](2);
        (bps[0], bps[1]) = (-9_950, -9_900);
        vm.prank(timelock);
        factory.setTemplate(bps, bps);
        vm.warp(FRI_OPEN - 3 hours);
        _post(1_000_000_000); // $10.00: every strike and edge rounds to 0
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.NoMarketsOpened.selector, address(nvda), FRI));
        _list(FRI);
    }

    /// Skip reason 6 (spec §6.4) with the C13 edges 185.50 and 191.00: the bucket is 5.50 wide; three bands of 96 bps
    /// at 191.00 are 5.5008, of 95 bps 5.4435.
    function test_rangeBucketNarrowerThanThreeBands_skipsReason6() public {
        IStockTokenAllowList.Asset memory a = _asset(true, BUDGET);
        a.tieBandBps = 96;
        vm.prank(timelock);
        allowList.setAsset(address(nvda), a);
        vm.warp(FRI_OPEN - 3 hours);
        uint256 snap = vm.snapshotState();
        _post(NVDA_PRICE);
        vm.expectEmit(true, true, false, true);
        emit IMarketFactory.MarketSkipped(address(nvda), FRI, 6, 6);
        address[] memory m = _list(FRI);
        assertEq(m[6], address(0));
        for (uint256 i; i < 6; ++i) {
            assertTrue(m[i] != address(0));
        }
        assertEq(factory.dayInfo(address(nvda), FRI).tieBandBps, 96);
        vm.revertToState(snap);
        a.tieBandBps = 95;
        vm.prank(timelock);
        allowList.setAsset(address(nvda), a);
        _post(NVDA_PRICE);
        assertTrue(_list(FRI)[6] != address(0), "a bucket of at least three bands lists");
    }

    /// Skip reason 6 at exact equality: at a $100 reference the edges [-150, 0] bps are 98.50 and 100.00, and
    /// 1.50 × 10,000 = 3 × 50 × 100.00, so the bucket is exactly three bands wide and lists. At 51 bps it is skipped.
    function test_rangeBucketOfExactlyThreeBands_lists() public {
        int16[] memory s = new int16[](1);
        s[0] = -500;
        int16[] memory e = new int16[](2);
        (e[0], e[1]) = (-150, 0);
        vm.prank(timelock);
        factory.setTemplate(s, e);
        vm.warp(FRI_OPEN - 3 hours);
        uint256 snap = vm.snapshotState();
        address[] memory m = _listAt(FRI, 10_000_000_000);
        assertTrue(m[1] != address(0), "equality is not narrower than three bands");
        int64[] memory edges = MockMarket(m[1]).config().edges;
        assertEq(edges[0], 9_850_000_000);
        assertEq(edges[1], 10_000_000_000);
        vm.revertToState(snap);
        IStockTokenAllowList.Asset memory a = _asset(true, BUDGET);
        a.tieBandBps = 51;
        vm.prank(timelock);
        allowList.setAsset(address(nvda), a);
        _post(10_000_000_000);
        vm.expectEmit(true, true, false, true);
        emit IMarketFactory.MarketSkipped(address(nvda), FRI, 1, 6);
        m = _list(FRI);
        assertEq(m[1], address(0));
    }

    // ---------- refusals ----------

    function test_refusals_stateAndAsset() public {
        vm.warp(FRI_OPEN - 3 hours);
        _post(NVDA_PRICE);

        vm.prank(guardian);
        factory.setListingPaused(true);
        vm.expectRevert(IMarketFactory.ListingIsPaused.selector);
        factory.listDay(address(nvda), FRI);
        vm.prank(guardian);
        factory.setListingPaused(false);

        address[] memory t = new address[](1);
        uint32[] memory d = new uint32[](1);
        (t[0], d[0]) = (address(nvda), FRI);
        vm.prank(guardian);
        factory.setSkip(t, d, true);
        assertTrue(factory.isSkipped(address(nvda), FRI));
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.DaySkipped.selector, address(nvda), FRI));
        factory.listDay(address(nvda), FRI);
        vm.prank(guardian);
        factory.setSkip(t, d, false);

        _setNvda(false, BUDGET);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.AssetNotListed.selector, address(nvda)));
        factory.listDay(address(nvda), FRI);
        _setNvda(true, BUDGET);

        beacon.setImplementation(address(0));
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.AssetNotListed.selector, address(nvda)));
        factory.listDay(address(nvda), FRI);
        beacon.setImplementation(makeAddr("implementation"));

        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.NoSession.selector, SAT));
        factory.listDay(address(nvda), SAT);

        factory.listDay(address(nvda), FRI);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.AlreadyListed.selector, address(nvda), FRI));
        factory.listDay(address(nvda), FRI);
    }

    /// No listing in the last hour before the halt (M9 H2): every market has a full fee ramp and a full 60-minute void
    /// average, and nobody lists a day whose night is already known.
    function test_listing_endsOneHourBeforeTheOpen() public {
        uint64[4] memory late = [FRI_OPEN - 3_600, FRI_OPEN - 1, FRI_OPEN, FRI_CLOSE - 1];
        for (uint256 i; i < 4; ++i) {
            vm.warp(late[i]);
            _post(NVDA_PRICE);
            vm.expectRevert(abi.encodeWithSelector(IMarketFactory.TooLate.selector, FRI));
            factory.listDay(address(nvda), FRI);
        }
        vm.warp(FRI_CLOSE); // that day is lost, the next one lists
        assertEq(_listAt(MON, NVDA_PRICE).length, 7);
    }

    /// An early close moves the bell, not the open: trading ends at the same minute (M9 H1).
    function test_earlyCloseDay_haltsAtItsOpen() public {
        uint32[] memory d = new uint32[](1);
        IExchangeCalendar.Session[] memory e = new IExchangeCalendar.Session[](1);
        (d[0], e[0]) = (FRI, IExchangeCalendar.Session(FRI_OPEN, FRI_OPEN + 12_600));
        vm.prank(timelock);
        calendar.setSessions(d, e);
        ILMSRMarket.Config memory c = MockMarket(_listFri()[0]).config();
        assertEq(c.openTs, FRI_OPEN);
        assertEq(c.haltTs, FRI_OPEN);
        assertEq(c.closeTs, FRI_OPEN + 12_600);
    }

    function test_refusals_depositsFrozen() public {
        vm.warp(FRI_OPEN - 3 hours);
        _post(NVDA_PRICE);
        pool.setFreezeFrom(uint64(block.timestamp));
        vm.expectRevert(MarketFactory.SweepsPending.selector);
        factory.listDay(address(nvda), FRI);
        pool.setFreezeFrom(uint64(block.timestamp + 1));
        assertEq(_list(FRI).length, 7);
    }

    function test_refusals_timingCorporateActionsQueue() public {
        vm.warp(FRI_OPEN - 3 hours);
        _post(NVDA_PRICE);
        nvda.setOraclePaused(true);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.OraclePaused.selector, address(nvda)));
        factory.listDay(address(nvda), FRI);
        nvda.setOraclePaused(false);

        nvda.schedule(1.01e18, FRI_CLOSE + 3600);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.CorporateActionPending.selector, address(nvda)));
        factory.listDay(address(nvda), FRI);
        nvda.schedule(1e18, 0);

        pool.setMaturedQueuePending(true);
        vm.expectRevert(IMarketFactory.QueuePending.selector);
        factory.listDay(address(nvda), FRI);
    }

    function test_refusal_tooEarly_beforePreviousClose() public {
        _listFri();
        _finalClose(FRI, NVDA_PRICE, ISettlementOracle.VoidReason.NONE);
        vm.warp(FRI_CLOSE - 1);
        vm.prank(lister);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.TooEarly.selector, MON));
        factory.listDay(address(nvda), MON);
        vm.warp(FRI_CLOSE);
        _list(MON);
        assertTrue(factory.hasMarkets(MON));
    }

    function test_refusal_tooEarly_farFuture() public {
        vm.warp(THU_OPEN - 3 hours);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.TooEarly.selector, TUE));
        factory.listDay(address(nvda), TUE);
    }

    function test_refusal_previousDayNotFinal() public {
        _listFri();
        vm.warp(MON_OPEN - 3 hours);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.PreviousDayNotFinal.selector, address(nvda), FRI));
        factory.listDay(address(nvda), MON);
    }

    // ---------- snapshots and locks ----------

    function test_snapshot_unaffectedByLaterEdits() public {
        _listFri();
        MockProxy other = new MockProxy(8, "RHNVDA / USD");
        other.push(NVDA_PRICE, block.timestamp);
        IStockTokenAllowList.Asset memory a = _asset(true, BUDGET);
        (a.clFeed, a.tieBandBps) = (address(other), 100);
        vm.prank(timelock);
        allowList.setAsset(address(nvda), a);
        IMarketFactory.DayInfo memory info = factory.dayInfo(address(nvda), FRI);
        assertEq(info.clFeed, address(feed));
        assertEq(info.tieBandBps, BAND);
        assertEq(info.closeTs, FRI_CLOSE);
    }

    function test_calendarLocksListedDay() public {
        _listFri();
        uint32[] memory d = new uint32[](1);
        IExchangeCalendar.Session[] memory s = new IExchangeCalendar.Session[](1);
        (d[0], s[0]) = (FRI, IExchangeCalendar.Session(FRI_OPEN, FRI_OPEN + 12_600));
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(IExchangeCalendar.DayLocked.selector, FRI));
        calendar.setSessions(d, s);
    }

    // ---------- fuzz ----------

    function testFuzz_strikesFollowStrikeMath(int64 price) public {
        price = int64(bound(price, 1e9, 1e12)); // $10 – $10,000, inside the scale guard
        vm.warp(FRI_OPEN - 3 hours);
        address[] memory m = _listAt(FRI, price);
        (int16[] memory bps,) = factory.template();
        int64[] memory expected = StrikeMath.positional(price, bps, TICK);
        for (uint256 i; i < bps.length; ++i) {
            if (expected[i] == 0) {
                assertEq(m[i], address(0));
            } else {
                assertEq(MockMarket(m[i]).config().edges[0], expected[i]);
            }
        }
    }
}

/// @notice The same with markets of 4 USDG.
contract MarketFactoryListDaySmallTest is MarketFactoryListDayTest {
    constructor() {
        BUDGET = 4e6;
    }
}
