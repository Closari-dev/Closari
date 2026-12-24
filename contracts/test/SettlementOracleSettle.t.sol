// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {LMSRMarket} from "../src/LMSRMarket.sol";
import {ILMSRMarket} from "../src/interfaces/ILMSRMarket.sol";
import {ISettlementOracle} from "../src/interfaces/ISettlementOracle.sol";
import {IStockTokenAllowList} from "../src/interfaces/IStockTokenAllowList.sol";
import {SettlementOracleHarness} from "./harness/SettlementOracleHarness.sol";
import {SettlementFixture} from "./utils/SettlementFixture.sol";

/// @notice settleMarkets with the tie band (Chainlink settlement spec §6.2). The C13 day for NVDA at $188.12 lists
///         ABOVE strikes 178.50, 182.50, 185.50, 191.00, 194.00, 197.50 (markets 0–5) and a RANGE with edges
///         185.50 and 191.00 (market 6, three buckets).
contract SettlementOracleSettleTest is SettlementFixture {
    int64 internal constant P = NVDA_PRICE;
    uint8 internal constant TIE = 3;

    address[] internal mk;

    function _m(uint256 i) internal view returns (LMSRMarket) {
        return LMSRMarket(mk[i]);
    }

    function _reason(uint256 i) internal view returns (uint8 r) {
        (, r,) = _m(i).finalInfo();
    }

    function _winner(uint256 i) internal view returns (uint8 w) {
        (w,,) = _m(i).finalInfo();
    }

    function _settleAll() internal {
        so.settleMarkets(address(nvda), FRI, 0, type(uint256).max);
    }

    function test_launchTemplate_strikesAndEdges() public {
        mk = _listAndFund();
        assertEq(mk.length, 7);
        int64[6] memory k =
            [int64(17_850_000_000), 18_250_000_000, 18_550_000_000, 19_100_000_000, 19_400_000_000, 19_750_000_000];
        for (uint256 i; i < 6; ++i) {
            assertEq(_m(i).config().edges[0], k[i]);
        }
        int64[] memory e = _m(6).config().edges;
        assertEq(e.length, 2);
        assertEq(e[0], 18_550_000_000);
        assertEq(e[1], 19_100_000_000);
    }

    function test_settle_requiresFinalClose() public {
        mk = _listAndFund();
        vm.expectRevert(ISettlementOracle.NotFinal.selector);
        _settleAll();
    }

    /// |S − K| × 10,000 ≤ 50 × S with K = 191.00: S = 191.95979899 ties, one unit more does not.
    function test_settle_tieBand_inclusiveAboveTheStrike() public {
        mk = _listAndFund();
        uint256 snap = vm.snapshotState();
        _closeAt(19_195_979_899);
        _settleAll();
        assertEq(_reason(3), TIE);
        assertEq(_reason(6), TIE, "the RANGE edge at 191.00 ties too");
        assertEq(_winner(4), 0, "194.00 is outside the band");
        vm.revertToState(snap);
        _closeAt(19_195_979_900);
        _settleAll();
        assertEq(uint8(_m(3).state()), uint8(ILMSRMarket.State.Resolved));
        assertEq(_winner(3), 1);
        assertEq(_winner(6), 2);
    }

    /// Below K = 191.00: S = 190.04975125 ties, one unit less does not.
    function test_settle_tieBand_inclusiveBelowTheStrike() public {
        mk = _listAndFund();
        uint256 snap = vm.snapshotState();
        _closeAt(19_004_975_125);
        _settleAll();
        assertEq(_reason(3), TIE);
        assertEq(_reason(6), TIE);
        vm.revertToState(snap);
        _closeAt(19_004_975_124);
        _settleAll();
        assertEq(_winner(3), 0);
        assertEq(_winner(6), 1);
    }

    /// `s`: [the highest S that ties above the edge, one unit more, the lowest S that ties below it, one unit less].
    ///      Inside the band market `i` voids TIE_ZONE; one unit outside it resolves (1 above the edge, 0 below).
    function _assertBand(uint256 i, int64[4] memory s) internal {
        for (uint256 k; k < 4; ++k) {
            uint256 snap = vm.snapshotState();
            _closeAt(s[k]);
            _settleAll();
            if (k % 2 == 0) {
                assertEq(_reason(i), TIE, "inside the band, inclusive");
            } else {
                assertEq(uint8(_m(i).state()), uint8(ILMSRMarket.State.Resolved), "one unit outside the band");
                assertEq(_winner(i), k == 1 ? 1 : 0);
            }
            vm.revertToState(snap);
        }
    }

    /// The lower RANGE edge 185.50, which is also ABOVE market 2: 186.43216080 and 184.57711443 tie, one unit further
    /// out does not (|S − E| × 10,000 ≤ 50 × S).
    function test_settle_tieBand_lowerRangeEdge_andItsStrike() public {
        mk = _listAndFund();
        int64[4] memory s = [int64(18_643_216_080), 18_643_216_081, 18_457_711_443, 18_457_711_442];
        _assertBand(6, s);
        _assertBand(2, s);
    }

    /// An ABOVE strike that is no range edge, 178.50 (market 0): 179.39698492 and 177.61194030 tie, one unit further
    /// out does not.
    function test_settle_tieBand_aboveOnlyStrike() public {
        mk = _listAndFund();
        _assertBand(0, [int64(17_939_698_492), 17_939_698_493, 17_761_194_030, 17_761_194_029]);
    }

    /// The band is the one the day was listed with, whatever its value: at 25 bps a price between 25 and 50 bps from an
    /// edge resolves, at 90 and 200 a price beyond 50 bps still ties. Each value is the last one inside its band or one
    /// unit outside it, at the outer strikes 178.50 and 197.50 and at the lower RANGE edge 185.50 (at 200 bps the
    /// RANGE market is not listed: skip reason 6).
    function test_settle_tieBand_otherThanTheLaunchBand() public {
        uint16[3] memory band = [uint16(25), 90, 200];
        int64[4][3] memory low = [
            [int64(17_894_736_842), 17_894_736_843, 17_805_486_285, 17_805_486_284],
            [int64(18_012_108_980), 18_012_108_981, 17_690_782_954, 17_690_782_953],
            [int64(18_214_285_714), 18_214_285_715, 17_500_000_000, 17_499_999_999]
        ];
        int64[4][3] memory high = [
            [int64(19_799_498_746), 19_799_498_747, 19_700_748_130, 19_700_748_129],
            [int64(19_929_364_278), 19_929_364_279, 19_573_835_481, 19_573_835_480],
            [int64(20_153_061_224), 20_153_061_225, 19_362_745_099, 19_362_745_098]
        ];
        int64[4][2] memory range = [
            [int64(18_596_491_228), 18_596_491_229, 18_503_740_649, 18_503_740_648],
            [int64(18_718_466_195), 18_718_466_196, 18_384_539_148, 18_384_539_147]
        ];
        uint256 clean = vm.snapshotState();
        for (uint256 b; b < 3; ++b) {
            IStockTokenAllowList.Asset memory a = _asset(true, BUDGET);
            a.tieBandBps = band[b];
            vm.prank(timelock);
            allowList.setAsset(address(nvda), a);
            mk = _listAndFund();
            assertEq(factory.dayInfo(address(nvda), FRI).tieBandBps, band[b]);
            _assertBand(0, low[b]);
            _assertBand(5, high[b]);
            if (b < 2) _assertBand(6, range[b]);
            else assertEq(mk[6], address(0), "a RANGE bucket narrower than three bands");
            vm.revertToState(clean);
        }
    }

    /// An exact tie end to end: the template [-50] at a $100.00 reference lists one ABOVE strike at 99.50, and
    /// S = 100.00 gives |S − K| × 10,000 = 5e11 = 50 × S, so the market voids TIE_ZONE (the band is inclusive). One
    /// unit above, 5.0000001e11 > 5.0000000005e11, and the market resolves YES.
    function test_settle_exactTie_endToEnd_voidsTieZone() public {
        int16[] memory strikes = new int16[](1);
        strikes[0] = -50;
        vm.prank(timelock);
        factory.setTemplate(strikes, new int16[](0));
        vm.warp(FRI_OPEN - 3 hours);
        mk = _fund(_listAt(FRI, 10_000_000_000));
        assertEq(mk.length, 1);
        assertEq(_m(0).config().edges[0], 9_950_000_000);
        uint256 snap = vm.snapshotState();
        _closeAt(10_000_000_000);
        _settleAll();
        assertEq(uint8(_close().dayVoid), uint8(ISettlementOracle.VoidReason.NONE), "no day void");
        assertEq(uint8(_m(0).state()), uint8(ILMSRMarket.State.Voided));
        assertEq(_reason(0), TIE, "an exact tie voids TIE_ZONE");
        vm.revertToState(snap);
        _closeAt(10_000_000_001);
        _settleAll();
        assertEq(uint8(_m(0).state()), uint8(ILMSRMarket.State.Resolved));
        assertEq(_winner(0), 1);
    }

    function test_tie_isRelativeToTheSettlementPrice_andInclusive() public {
        SettlementOracleHarness h = new SettlementOracleHarness();
        assertTrue(h.tie(20_000_000_000, 19_900_000_000, 50)); // |S − E| = 0.5% of S exactly
        assertFalse(h.tie(20_000_000_000, 19_899_999_999, 50));
        assertTrue(h.tie(20_000_000_000, 20_100_000_000, 50));
        assertFalse(h.tie(20_000_000_000, 20_100_000_001, 50));
        assertTrue(h.tie(20_000_000_000, 20_400_000_000, 200));
        assertFalse(h.tie(20_000_000_000, 20_400_000_001, 200));
    }

    function test_settle_rangeBuckets_andAboveWinners() public {
        mk = _listAndFund();
        int64[3] memory s = [int64(18_000_000_000), P, 20_000_000_000];
        for (uint8 b; b < 3; ++b) {
            uint256 snap = vm.snapshotState();
            _closeAt(s[b]);
            _settleAll();
            assertEq(_winner(6), b, "the number of edges below S");
            vm.revertToState(snap);
        }
        _closeAt(P);
        _settleAll();
        uint8[6] memory want = [uint8(1), 1, 1, 0, 0, 0];
        for (uint256 i; i < 6; ++i) {
            assertEq(_winner(i), want[i]);
        }
    }

    function test_settle_dayVoidVoidsEveryMarket() public {
        mk = _listAndFund();
        nvda.setOraclePaused(true);
        _closeAt(P);
        _settleAll();
        for (uint256 i; i < mk.length; ++i) {
            assertEq(_reason(i), uint8(ISettlementOracle.VoidReason.ORACLE_PAUSED));
        }
    }

    function test_settle_staleDay_voidsEveryMarket() public {
        uint80 rid = _listAndFundFromRoundAt(P, FC - 87_301); // the listing's round stays the last before the bell
        mk = factory.marketsOf(address(nvda), FRI);
        vm.warp(FS);
        _settle(rid);
        _settleAll();
        for (uint256 i; i < mk.length; ++i) {
            assertEq(_reason(i), uint8(ISettlementOracle.VoidReason.STALE));
        }
    }

    function test_settle_usesTheListedBand_notTheLiveAllowList() public {
        mk = _listAndFund();
        IStockTokenAllowList.Asset memory a = _asset(true, BUDGET);
        a.tieBandBps = 200;
        vm.prank(timelock);
        allowList.setAsset(address(nvda), a);
        _closeAt(19_195_979_900); // outside a 50 bps band, inside a 200 bps one
        _settleAll();
        assertEq(_winner(3), 1, "the day keeps the band it was listed with (I17)");
    }

    function test_settle_whileUsdgPaused_claimsWait() public {
        mk = _listAndFund();
        vm.prank(alice);
        _m(0).buy(1, _scaled(10), type(uint256).max, type(uint64).max, address(0)); // YES on the 178.50 strike
        _closeAt(P);
        usdg.setPaused(true);
        _settleAll(); // settlement moves no tokens, so a USDG pause cannot block it
        for (uint256 i; i < mk.length; ++i) {
            if (mk[i] != address(0)) assertTrue(_m(i).state() != ILMSRMarket.State.Trading);
        }
        assertEq(_m(0).claim(alice), 0, "deferred while USDG is paused");
        usdg.setPaused(false);
        assertEq(_m(0).claim(alice), _scaled(10));
    }

    function test_settle_skipsEmptyAndFinal_batchBountyToTheFinishingCall() public {
        pool.setRefuseMarket(factory.predictMarket(address(nvda), FRI, 2), true);
        mk = _listAndFund();
        assertEq(mk[2], address(0));
        vm.prank(guardian);
        factory.guardianVoid(mk[1], keccak256("closure"));
        assertEq(_reason(1), uint8(ISettlementOracle.VoidReason.GUARDIAN));
        _closeAt(P);
        vm.prank(alice);
        so.settleMarkets(address(nvda), FRI, 0, 3); // settles 0, skips the voided 1 and the empty 2
        assertEq(router.bounties(alice), 0, "a partial call earns nothing");
        vm.prank(bob);
        so.settleMarkets(address(nvda), FRI, 3, 100); // `to` is clamped; this call finishes the day
        assertEq(router.bounties(bob), 1e6, "the finishing call earns the batch bounty");
        for (uint256 i; i < mk.length; ++i) {
            if (mk[i] != address(0)) assertTrue(_m(i).state() != ILMSRMarket.State.Trading);
        }
        assertEq(_reason(1), uint8(ISettlementOracle.VoidReason.GUARDIAN), "a final market is never touched");
        vm.prank(alice);
        so.settleMarkets(address(nvda), FRI, 0, 100); // nothing left to settle
        assertEq(router.bounties(alice), 0, "one batch bounty per token-day");
    }

    function test_settle_oneMarketCalls_onlyTheLastEarns() public {
        mk = _listAndFund();
        _closeAt(P);
        uint256 n = mk.length;
        for (uint256 i; i + 1 < n; ++i) {
            vm.prank(alice);
            so.settleMarkets(address(nvda), FRI, i, i + 1);
        }
        assertEq(router.bounties(alice), 0);
        vm.prank(bob);
        so.settleMarkets(address(nvda), FRI, n - 1, n);
        assertEq(router.bounties(bob), 1e6);
    }
}

/// @notice The same with markets of 4 USDG.
contract SettlementOracleSettleSmallTest is SettlementOracleSettleTest {
    constructor() {
        BUDGET = 4e6;
    }
}
