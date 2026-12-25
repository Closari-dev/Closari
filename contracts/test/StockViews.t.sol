// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {LMSRMarket} from "../src/LMSRMarket.sol";
import {StockView} from "../src/base/StockView.sol";
import {StockViews} from "../src/base/StockViews.sol";
import {ILMSRMarket} from "../src/interfaces/ILMSRMarket.sol";
import {IMarketFactory} from "../src/interfaces/IMarketFactory.sol";
import {ISettlementOracle} from "../src/interfaces/ISettlementOracle.sol";
import {IStockTokenAllowList} from "../src/interfaces/IStockTokenAllowList.sol";
import {IB20Factory, IOracleRegistry} from "../src/interfaces/external/IB20.sol";
import {IStockToken} from "../src/interfaces/external/IStockToken.sol";
import {MockB20, MockOracleRegistry} from "./mocks/MockB20.sol";
import {BaseStockFixture} from "./utils/BaseStockFixture.sol";
import {VmSafe} from "forge-std/Vm.sol";

/// @notice The two Base contracts by themselves (settlement spec §8.5, C45).
contract StockViewsTest is BaseStockFixture {
    function _view() internal view returns (StockView) {
        return StockView(address(nvda));
    }

    function test_view_answersFromTokenAndRegistry() public {
        StockView v = _view();
        assertEq(v.token(), address(b20));
        assertEq(address(v.registry()), address(registry));
        assertEq(v.HUB(), address(hub));
        assertEq(v.uiMultiplier(), b20.uiMultiplier());
        assertFalse(v.oraclePaused());
        registry.setOraclePaused(address(b20), true);
        assertTrue(v.oraclePaused());
        b20.updateUIMultiplier(8e18, block.timestamp + 1 hours);
        assertEq(v.uiMultiplier(), 1000537939576369481);
        assertEq(v.newUIMultiplier(), 8e18);
        assertEq(v.effectiveAt(), block.timestamp + 1 hours);
        vm.warp(block.timestamp + 1 hours);
        assertEq(v.uiMultiplier(), 8e18, "due without a transaction");
    }

    /// The stock token itself has no pause: this is why the view exists.
    function test_theTokenItself_doesNotAnswerOraclePaused() public {
        vm.expectRevert(IStockToken.oraclePaused.selector);
        IStockToken(address(b20)).oraclePaused();
    }

    function test_constructor_andSetRegistry_refuseARegistryWithoutCode() public {
        address nobody = makeAddr("nobody");
        vm.expectRevert(abi.encodeWithSelector(StockViews.RegistryWithoutCode.selector, nobody));
        this.newHub(nobody);
        vm.expectRevert(abi.encodeWithSelector(StockViews.RegistryWithoutCode.selector, address(0)));
        this.newHub(address(0));
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(StockViews.RegistryWithoutCode.selector, nobody));
        hub.setRegistry(IOracleRegistry(nobody));
        assertEq(address(hub.registry()), address(registry));
    }

    function newHub(address registry_) external {
        new StockViews(IB20Factory(address(b20Factory)), IOracleRegistry(registry_), timelock);
    }

    function test_setRegistry_timelockOnly() public {
        MockOracleRegistry next = new MockOracleRegistry();
        address[3] memory others = [guardian, alice, address(this)];
        for (uint256 i; i < 3; ++i) {
            vm.prank(others[i]);
            vm.expectRevert(StockViews.NotTimelock.selector);
            hub.setRegistry(IOracleRegistry(address(next)));
        }
        vm.expectEmit(true, false, false, true, address(hub));
        emit StockViews.RegistrySet(address(next));
        vm.prank(timelock);
        hub.setRegistry(IOracleRegistry(address(next)));
        assertEq(address(hub.registry()), address(next));
    }

    /// The factory's prefix query says yes to an address where nothing was made. The one that is asked does not.
    function test_create_refusesWhatIsNoFinishedB20() public {
        address made = address(uint160(0xb2) << 152 | 0x1234);
        assertTrue(b20Factory.isB20(made));
        vm.expectRevert(abi.encodeWithSelector(StockViews.NotAB20.selector, made));
        hub.create(made);
    }

    function test_create_failsWhenASourceDoesNotAnswer() public {
        MockB20 other = new MockB20("X", 1e18);
        b20Factory.setInitialized(address(other), true);
        registry.setBroken(true);
        vm.expectRevert();
        hub.create(address(other));
        assertEq(hub.viewOf(address(other), address(registry)), address(0), "nothing is left");
        registry.setBroken(false);
        address v = hub.create(address(other));
        assertEq(hub.create(address(other)), v, "one view a token");
    }

    /// What the launch tools compare: the address is known before the view exists.
    function test_theAddressFollowsFromTokenAndRegistry() public {
        MockB20 other = new MockB20("TSLAc", 1e18);
        b20Factory.setInitialized(address(other), true);
        bytes32 init = keccak256(abi.encodePacked(type(StockView).creationCode, abi.encode(address(other), registry)));
        address want = vm.computeCreate2Address(bytes32(0), init, address(hub));
        assertEq(want.code.length, 0);
        vm.expectEmit(true, true, false, true, address(hub));
        emit StockViews.ViewCreated(address(other), address(registry), want);
        vm.prank(alice); // anybody
        assertEq(hub.create(address(other)), want);
        assertEq(hub.viewOf(address(other), address(registry)), want);
        assertEq(want.codehash, hub.VIEW_CODEHASH());
    }

    /// KNOWN, by design: a look-alike passes `create` and `isGenuine`. Only the timelock's entry makes it a stock of
    /// Closari's, and `token()` shows what it stands for.
    function test_known_aLookAlikeGetsAView_andIsNotListed() public {
        MockB20 fake = new MockB20("NVDAc", 1000537939576369481);
        b20Factory.setInitialized(address(fake), true);
        address v = hub.create(address(fake));
        assertTrue(allowList.isGenuine(v));
        assertEq(StockView(v).token(), address(fake));
        vm.warp(FRI_OPEN - 3 hours);
        _post(NVDA_PRICE);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.AssetNotListed.selector, v));
        factory.listDay(v, FRI);
    }

    /// Anybody can deploy the same source. The hub's address is part of a view's code, so the allow-list tells them apart.
    function test_aViewOfAnotherHub_isRefused() public {
        address v = _hub(registry).create(address(b20));
        assertTrue(v.codehash != address(nvda).codehash);
        assertFalse(allowList.isGenuine(v));
        IStockTokenAllowList.Asset memory a = _asset(true, BUDGET);
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(IStockTokenAllowList.NotGenuine.selector, v));
        allowList.setAsset(v, a);
        address own = address(new StockView(address(b20), IOracleRegistry(address(registry))));
        assertFalse(allowList.isGenuine(own), "made without a hub");
    }

    /// The hub's opening view has no token: it passes as genuine and answers nothing, so it can never be listed.
    function test_theViewWithoutAToken_answersNothing() public {
        address v = vm.computeCreateAddress(address(hub), 1);
        assertEq(v.codehash, hub.VIEW_CODEHASH());
        assertEq(StockView(v).token(), address(0));
        vm.expectRevert();
        StockView(v).uiMultiplier();
        vm.expectRevert();
        StockView(v).oraclePaused();
    }

    /// The reads are STATICCALLs of view functions: nothing is written, and a token that tries to write cannot.
    function test_reads_writeNothing_andCannotBeUsedToWrite() public {
        StockView v = _view();
        vm.startStateDiffRecording();
        v.uiMultiplier();
        v.newUIMultiplier();
        v.effectiveAt();
        v.oraclePaused();
        VmSafe.AccountAccess[] memory acc = vm.stopAndReturnStateDiff();
        uint256 reads;
        for (uint256 i; i < acc.length; ++i) {
            for (uint256 k; k < acc[i].storageAccesses.length; ++k) {
                assertFalse(acc[i].storageAccesses[k].isWrite, "a read wrote");
                ++reads;
            }
        }
        assertGt(reads, 0);

        WritingToken evil = new WritingToken(factory, MONDAY);
        b20Factory.setInitialized(address(evil), true);
        vm.expectRevert(); // its uiMultiplier tries to write and to call back
        hub.create(address(evil));
        assertEq(evil.calls(), 0);
    }

    uint32 internal constant MONDAY = MON;

    /// Every amount of gas: a pause is never read as "not paused", and a failure is a revert.
    function testFuzz_pause_atEveryGas(uint256 g, bool paused) public {
        registry.setOraclePaused(address(b20), paused);
        (bool ok, bytes memory r) =
            address(nvda).staticcall{gas: bound(g, 0, 60_000)}(abi.encodeCall(IStockToken.oraclePaused, ()));
        if (ok) assertEq(abi.decode(r, (bool)), paused);
    }

    function testFuzz_multiplier_atEveryGas(uint256 g) public view {
        (bool ok, bytes memory r) =
            address(nvda).staticcall{gas: bound(g, 0, 60_000)}(abi.encodeCall(IStockToken.uiMultiplier, ()));
        if (ok) assertEq(abi.decode(r, (uint256)), 1000537939576369481);
    }
}

/// @dev A forged view: its constructor writes any two values into its storage and leaves a copy of the genuine code behind.
///      So it has the genuine code hash and the genuine HUB().
contract ForgedView {
    address internal _token;
    address internal _registry;

    constructor(address genuine, address token_, address registry_) {
        (_token, _registry) = (token_, registry_);
        bytes memory code = genuine.code;
        assembly ("memory-safe") {
            return(add(code, 0x20), mload(code))
        }
    }
}

/// @dev A B20 look-alike that writes and calls back when it is read.
contract WritingToken {
    IMarketFactory internal immutable FACTORY;
    uint32 internal immutable DAY;
    uint256 public calls;

    constructor(IMarketFactory f, uint32 day) {
        (FACTORY, DAY) = (f, day);
    }

    function uiMultiplier() external returns (uint256) {
        ++calls;
        FACTORY.listDay(msg.sender, DAY);
        return 1e18;
    }

    function multiplier() external returns (uint256) {
        ++calls;
        return 1e18;
    }
}

/// @notice Days on Base's token and registry with every other contract of Closari as it is.
contract StockViewsDayTest is BaseStockFixture {
    uint256 internal constant DIVIDEND = 1001250567336180055;

    function _day() internal returns (LMSRMarket m) {
        m = LMSRMarket(_listAndFund()[0]);
        _buy(m);
    }

    function _buy(LMSRMarket m) internal {
        vm.prank(alice);
        m.buy(1, 10e6, type(uint256).max, type(uint64).max, address(0));
    }

    function _stopped(LMSRMarket m) internal {
        vm.prank(alice);
        vm.expectRevert(ILMSRMarket.CorporateActionVisible.selector);
        m.buy(1, 10e6, type(uint256).max, type(uint64).max, address(0));
        vm.prank(alice);
        vm.expectRevert(ILMSRMarket.CorporateActionVisible.selector);
        m.sell(1, 1e6, 0, type(uint64).max, address(0));
    }

    function _reason(LMSRMarket m) internal view returns (uint8 r) {
        (, r,) = m.finalInfo();
    }

    function _paidOut(LMSRMarket m) internal {
        uint256 before = usdg.balanceOf(alice);
        m.claim(alice);
        assertGt(usdg.balanceOf(alice), before, "the trader is paid");
        if (m.state() == ILMSRMarket.State.Resolved) fr.distribute(address(m));
        m.sweep();
        assertLe(usdg.balanceOf(address(m)), 3, "nothing but rounding stays");
    }

    function test_usualDay() public {
        LMSRMarket m = _day();
        _closeAndSettleFri(NVDA_PRICE);
        assertEq(uint8(_close().dayVoid), 0);
        assertEq(uint8(m.state()), uint8(ILMSRMarket.State.Resolved));
        _paidOut(m);
    }

    /// What happened to NVDAc on 2026-10-01 and 2026-12-23: the multiplier rose at once, during the session.
    function test_dividendAtOnce_afterTheOpen_voidsAtTheOpeningPrices() public {
        LMSRMarket m = _day();
        vm.warp(FRI_OPEN + 4 hours);
        b20.updateMultiplier(DIVIDEND);
        _closeAndSettleFri(NVDA_PRICE);
        assertEq(_reason(m), uint8(ISettlementOracle.VoidReason.CORP_ACTION));
        (,, uint256[] memory v) = m.finalInfo();
        assertEq(v[1], m.config().priorWad[1]);
        _paidOut(m);
    }

    function test_dividendAtOnce_whileTrading_stopsTrades() public {
        LMSRMarket m = _day();
        b20.updateMultiplier(DIVIDEND);
        _stopped(m);
    }

    /// Between the bell and the settling call it voids as well, although the round at the bell is good.
    function test_dividendAtOnce_betweenTheCloseAndTheSettlement_voids() public {
        LMSRMarket m = _day();
        uint80 rid = _roundAt(NVDA_PRICE, FC - 60);
        vm.warp(FC + 60);
        b20.updateMultiplier(DIVIDEND);
        vm.warp(FS);
        _settle(rid);
        so.settleMarkets(address(nvda), FRI, 0, 7);
        assertEq(_reason(m), uint8(ISettlementOracle.VoidReason.CORP_ACTION));
        _paidOut(m);
    }

    function test_dividendAfterTheSettlement_changesNothing() public {
        LMSRMarket m = _day();
        _closeAt(NVDA_PRICE);
        b20.updateMultiplier(DIVIDEND);
        registry.setOraclePaused(address(b20), true);
        so.settleMarkets(address(nvda), FRI, 0, 7);
        assertEq(uint8(m.state()), uint8(ILMSRMarket.State.Resolved));
    }

    /// The SNDKc split of 2026-11-20: paused eleven minutes before the bell, recorded after it, effective at midnight.
    function test_split_pausedBeforeTheBell_voidsThatDay_andNoListingUntilTheEnd() public {
        LMSRMarket m = _day();
        vm.warp(FC - 11 minutes);
        registry.setOraclePaused(address(b20), true);
        _closeAndSettleFri(NVDA_PRICE);
        assertEq(_reason(m), uint8(ISettlementOracle.VoidReason.ORACLE_PAUSED));
        _paidOut(m);
        vm.warp(FC + 53 minutes);
        b20.updateUIMultiplier(8003e15, FC + 8 hours);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.OraclePaused.selector, address(nvda)));
        _list(MON);
        registry.setOraclePaused(address(b20), false);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.CorporateActionPending.selector, address(nvda)));
        _list(MON);
        vm.warp(FC + 9 hours);
        assertTrue(_list(MON)[0] != address(0), "after the split a day lists again");
        assertEq(factory.dayInfo(address(nvda), MON).multiplierSnapshot, 8003e15);
    }

    function test_pause_stopsTrades() public {
        LMSRMarket m = _day();
        registry.setOraclePaused(address(b20), true);
        _stopped(m);
        registry.setOraclePaused(address(b20), false);
        _buy(m);
    }

    /// The registry does not answer: no trade, no settlement by anybody, and the usual way out after two hours.
    function test_registryDown_endsByVoidExpired_everybodyIsPaid() public {
        LMSRMarket m = _day();
        registry.setBroken(true);
        _endsByVoidExpired(m);
    }

    /// The token stops answering for good.
    function test_tokenDown_endsByVoidExpired_everybodyIsPaid() public {
        LMSRMarket m = _day();
        vm.etch(address(b20), hex"fe");
        _endsByVoidExpired(m);
    }

    /// Even without code at the token's address.
    function test_tokenGone_endsByVoidExpired_everybodyIsPaid() public {
        LMSRMarket m = _day();
        vm.etch(address(b20), "");
        _endsByVoidExpired(m);
    }

    function _endsByVoidExpired(LMSRMarket m) internal {
        vm.prank(alice);
        vm.expectRevert();
        m.buy(1, 1e6, type(uint256).max, type(uint64).max, address(0));
        uint80 rid = _roundAt(NVDA_PRICE, FC - 60);
        vm.warp(FS);
        vm.expectRevert();
        so.settleClose(address(nvda), FRI, rid);
        assertFalse(_close().final_);
        vm.warp(FC + so.SETTLE_WINDOW() + 1);
        so.voidExpired(address(nvda), FRI);
        so.settleMarkets(address(nvda), FRI, 0, 7);
        assertEq(_reason(m), uint8(ISettlementOracle.VoidReason.NO_PRICE));
        _paidOut(m);
        address[] memory mk = factory.marketsOf(address(nvda), FRI);
        for (uint256 i = 1; i < mk.length; ++i) {
            LMSRMarket(mk[i]).sweep();
        }
        assertEq(hp.reserved(), 0);
        uint256 all = hp.balanceOf(seeder);
        vm.prank(seeder);
        assertGt(hp.withdrawInstant(all, seeder, 0), 0, "and the pool pays its holders");
    }

    /// forge-config: default.fuzz.runs = 2000
    /// forge-config: release.fuzz.runs = 100000
    /// Whatever gas a caller gives, a settlement is right or reverts: no cut-off read becomes a void or hides a pause.
    function testFuzz_settlement_atEveryGas(uint256 g, bool paused) public {
        _day();
        uint80 rid = _roundAt(NVDA_PRICE, FC - 60);
        vm.warp(FS);
        registry.setOraclePaused(address(b20), paused);
        (bool ok,) =
            address(so).call{gas: bound(g, 21_000, 500_000)}(abi.encodeCall(so.settleClose, (address(nvda), FRI, rid)));
        uint8 want = paused ? uint8(ISettlementOracle.VoidReason.ORACLE_PAUSED) : 0;
        if (ok) assertEq(uint8(_close().dayVoid), want);
        else assertFalse(_close().final_);
    }

    /// forge-config: default.fuzz.runs = 2000
    /// forge-config: release.fuzz.runs = 100000
    /// The same for a trade while the feed is paused: no amount of gas lets it through.
    function testFuzz_trade_whilePaused_atEveryGas(uint256 g) public {
        LMSRMarket m = _day();
        registry.setOraclePaused(address(b20), true);
        vm.prank(alice);
        (bool ok,) = address(m).call{gas: bound(g, 21_000, 1_000_000)}(
            abi.encodeCall(m.buy, (1, 1e6, type(uint256).max, type(uint64).max, address(0)))
        );
        assertFalse(ok);
    }

    /// KNOWN, accepted as trust in the issuer (review of 2026-12-25): the guards read in the settling call and not at the bell.
    /// A pause over the bell that is lifted before the settling call leaves no trace.
    function test_known_pauseLiftedBeforeTheSettlement_leavesNoTrace() public {
        LMSRMarket m = _day();
        uint80 rid = _roundAt(NVDA_PRICE, FC - 1 hours);
        vm.warp(FC - 30 minutes);
        registry.setOraclePaused(address(b20), true);
        vm.warp(FC + 2 minutes);
        registry.setOraclePaused(address(b20), false);
        vm.warp(FS);
        _settle(rid);
        so.settleMarkets(address(nvda), FRI, 0, 7);
        assertEq(uint8(_close().dayVoid), 0);
        assertEq(uint8(m.state()), uint8(ILMSRMarket.State.Resolved));
    }

    /// KNOWN, the same: a multiplier 40% higher over the bell moves the feed by 40%, and the day settles there.
    function test_known_multiplierRestoredBeforeTheSettlement_decidesThePrice() public {
        _day();
        uint256 usual = b20.uiMultiplier();
        vm.warp(FC - 5 minutes);
        b20.updateMultiplier(usual * 14 / 10);
        uint80 rid = _roundAt(NVDA_PRICE * 14 / 10, FC - 60);
        vm.warp(FC + 2 minutes);
        b20.updateMultiplier(usual);
        vm.warp(FS);
        _settle(rid);
        assertEq(uint8(_close().dayVoid), 0);
        assertEq(_close().price8, NVDA_PRICE * 14 / 10);
    }

    /// Coinbase moves to another registry while the old view has a day listed. Without the guardian's skip anybody could list
    /// that day for the new view too, and the stock's budget would go out twice.
    function test_newRegistry_theSkippedDayIsNotListedTwice() public {
        _listAndFund();
        MockOracleRegistry next = new MockOracleRegistry();
        IStockTokenAllowList.Asset memory a = _asset(true, BUDGET);
        vm.startPrank(timelock);
        hub.setRegistry(IOracleRegistry(address(next)));
        address v = hub.create(address(b20));
        allowList.setAsset(v, a);
        vm.stopPrank();
        uint256 before = vm.snapshotState();
        vm.warp(FRI_OPEN - 2 hours);
        vm.prank(lister);
        assertTrue(factory.listDay(v, FRI)[0] != address(0), "without the skip it is listed twice");
        vm.revertToState(before);

        address[] memory tokens = new address[](1);
        uint32[] memory days_ = new uint32[](1);
        (tokens[0], days_[0]) = (v, FRI);
        vm.prank(guardian);
        factory.setSkip(tokens, days_, true);
        vm.warp(FRI_OPEN - 2 hours);
        vm.prank(lister);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.DaySkipped.selector, v, FRI));
        factory.listDay(v, FRI);
    }

    function _forged() internal returns (address forged, MockOracleRegistry own) {
        own = new MockOracleRegistry();
        forged = address(new ForgedView(address(nvda), address(b20), address(own)));
    }

    function _refusesEveryRead(address v) internal view {
        bytes[4] memory reads = [
            abi.encodeCall(IStockToken.uiMultiplier, ()),
            abi.encodeCall(IStockToken.newUIMultiplier, ()),
            abi.encodeCall(IStockToken.effectiveAt, ()),
            abi.encodeCall(IStockToken.oraclePaused, ())
        ];
        for (uint256 i; i < 4; ++i) {
            (bool ok, bytes memory ret) = v.staticcall(reads[i]);
            assertFalse(ok, "a forged view answered");
            assertEq(ret, abi.encodeWithSelector(StockView.NotFromHub.selector));
        }
    }

    /// Found by the review of 2026-12-25. A forged view with the real token and its maker's own registry passes the code
    /// hash, HUB() and token(). It must not answer, so no day can be listed with it.
    function test_forgedView_answersNothing_andCannotBeListed() public {
        (address forged, MockOracleRegistry own) = _forged();
        assertTrue(allowList.isGenuine(forged), "the code hash cannot tell");
        assertEq(StockView(forged).HUB(), address(hub));
        assertEq(StockView(forged).token(), address(b20));
        _refusesEveryRead(forged);
        own.setOraclePaused(address(b20), true);
        _refusesEveryRead(forged);

        // KNOWN: setAsset reads nothing of the token, so it takes the forged view. `viewOf` is what tells them apart.
        assertTrue(hub.viewOf(address(b20), address(own)) != forged);
        IStockTokenAllowList.Asset memory a = _asset(true, BUDGET);
        vm.prank(timelock);
        allowList.setAsset(forged, a);
        vm.warp(FRI_OPEN - 3 hours);
        _post(NVDA_PRICE);
        vm.prank(lister);
        vm.expectRevert(StockView.NotFromHub.selector);
        factory.listDay(forged, FRI);
    }

    /// The same copy with the genuine registry, and the hub's own view without a token.
    function test_onlyTheViewThatTheHubNamesAnswers() public {
        _refusesEveryRead(address(new ForgedView(address(nvda), address(b20), address(registry))));
        _refusesEveryRead(vm.computeCreateAddress(address(hub), 1));
        assertEq(StockView(address(nvda)).uiMultiplier(), b20.uiMultiplier());
    }

    /// Even if a day were listed with one (here the hub is made to say yes for a moment), nobody could trade on it or decide
    /// it by a pause in their own registry. It ends like any day without a price.
    function test_forgedView_onAListedDay_neitherTradesNorSettles() public {
        (address forged, MockOracleRegistry own) = _forged();
        IStockTokenAllowList.Asset memory a = _asset(true, BUDGET);
        vm.prank(timelock);
        allowList.setAsset(forged, a);
        bytes memory ask = abi.encodeCall(hub.viewOf, (address(b20), address(own)));
        vm.mockCall(address(hub), ask, abi.encode(forged));
        vm.warp(FRI_OPEN - 3 hours);
        _post(NVDA_PRICE);
        vm.prank(lister);
        LMSRMarket m = LMSRMarket(factory.listDay(forged, FRI)[0]);
        vm.clearMockedCalls();

        vm.prank(alice);
        vm.expectRevert(StockView.NotFromHub.selector);
        m.buy(1, 1e6, type(uint256).max, type(uint64).max, address(0));
        own.setOraclePaused(address(b20), true);
        uint80 rid = _roundAt(NVDA_PRICE, FC - 60);
        vm.warp(FS);
        vm.expectRevert(StockView.NotFromHub.selector);
        so.settleClose(forged, FRI, rid);
        vm.warp(FC + so.SETTLE_WINDOW() + 1);
        so.voidExpired(forged, FRI);
        so.settleMarkets(forged, FRI, 0, 7);
        assertEq(_reason(m), uint8(ISettlementOracle.VoidReason.NO_PRICE));
    }

    /// After a halt of Base's sequencer the chain's clock can be behind the real one. Trades count by the chain's clock, so
    /// somebody can buy with knowledge of the open (KNOWN). By the same clock the guardian can still void.
    function test_chainClockBehind_theGuardianCanStillVoid() public {
        LMSRMarket m = _day();
        vm.warp(FRI_OPEN - 10 minutes); // the real time may already be after the open
        _buy(m);
        address[] memory mk = factory.marketsOf(address(nvda), FRI);
        vm.warp(FRI_OPEN - 1);
        for (uint256 i; i < mk.length; ++i) {
            vm.prank(guardian);
            factory.guardianVoid(mk[i], keccak256("sequencer halt"));
        }
        vm.prank(alice);
        vm.expectRevert(ILMSRMarket.NotTrading.selector);
        m.buy(1, 1e6, type(uint256).max, type(uint64).max, address(0));
        assertEq(_reason(m), uint8(ISettlementOracle.VoidReason.GUARDIAN));
        _paidOut(m);
    }

    /// From the chain's own halt time on it is too late for that.
    function test_chainClockAtTheHalt_theGuardianIsTooLate() public {
        LMSRMarket m = _day();
        vm.warp(FRI_OPEN);
        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.PastHalt.selector, address(m)));
        factory.guardianVoid(address(m), keccak256("sequencer halt"));
    }

    /// Coinbase moves to another registry while a day is live. The day keeps its own; a new view is listed afterwards.
    function test_newRegistry_aLiveDayKeepsItsOwn() public {
        LMSRMarket m = _day();
        MockOracleRegistry next = new MockOracleRegistry();
        IStockTokenAllowList.Asset memory a = _asset(true, BUDGET);
        IStockTokenAllowList.Asset memory off = _asset(false, BUDGET);
        // One batch of the timelock.
        vm.startPrank(timelock);
        hub.setRegistry(IOracleRegistry(address(next)));
        address v = hub.create(address(b20));
        allowList.setAsset(address(nvda), off);
        allowList.setAsset(v, a);
        vm.stopPrank();
        next.setOraclePaused(address(b20), true);
        _buy(m); // what the new one says does not reach the day, and neither does the old view's leaving the list
        assertTrue(v != address(nvda));
        assertEq(StockView(v).token(), address(b20));
        assertEq(address(StockView(v).registry()), address(next));
        assertTrue(allowList.isGenuine(v) && allowList.isGenuine(address(nvda)));
        _closeAndSettleFri(NVDA_PRICE);
        assertEq(uint8(_close().dayVoid), 0);
        _paidOut(m);

        next.setOraclePaused(address(b20), false);
        vm.prank(lister);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.AssetNotListed.selector, address(nvda)));
        factory.listDay(address(nvda), MON);
        vm.prank(lister);
        assertTrue(factory.listDay(v, MON)[0] != address(0));
    }
}
