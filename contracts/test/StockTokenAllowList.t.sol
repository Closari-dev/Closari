// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {StockTokenAllowList} from "../src/StockTokenAllowList.sol";
import {IStockTokenAllowList} from "../src/interfaces/IStockTokenAllowList.sol";
import {MockAggregator} from "./mocks/MockAggregator.sol";
import {
    MockBeacon,
    MockBeaconBurnsGas,
    MockBeaconCostly,
    MockBeaconDirtyReturn,
    MockBeaconShortReturn
} from "./mocks/MockBeacon.sol";
import {MockProxy} from "./mocks/MockProxy.sol";
import {MockStockToken, MockStockTokenLookalike} from "./mocks/MockStockToken.sol";
import {Test} from "forge-std/Test.sol";

contract StockTokenAllowListTest is Test {
    address timelock = makeAddr("timelock");
    MockBeacon beacon;
    MockStockToken nvda;
    MockStockToken spy;
    MockStockTokenLookalike fake;
    MockProxy feed8;
    MockProxy feed18;
    StockTokenAllowList list;

    function setUp() public {
        beacon = new MockBeacon(makeAddr("implementation"));
        nvda = new MockStockToken(1e18);
        spy = new MockStockToken(1.001718e18);
        fake = new MockStockTokenLookalike(1e18);
        feed8 = new MockProxy(8, "RHNVDA / USD");
        feed18 = new MockProxy(18, "BAD / USD");
        feed8.push(18_812_000_000, block.timestamp); // a live answer (C16)
        list = new StockTokenAllowList(address(beacon), address(nvda).codehash, timelock);
    }

    function _asset(address feed) internal pure returns (IStockTokenAllowList.Asset memory) {
        return IStockTokenAllowList.Asset({
            clFeed: feed,
            tickPrice8: 50_000_000,
            tieBandBps: 50,
            volBps: 300,
            budgetAbove: 2_000e6,
            budgetRange: 2_000e6,
            listed: true
        });
    }

    function test_isGenuine_matchesCodehashAndLiveBeacon() public {
        assertTrue(list.isGenuine(address(nvda)));
        assertTrue(list.isGenuine(address(spy)));
        assertFalse(list.isGenuine(address(fake)));
        assertFalse(list.isGenuine(makeAddr("eoa")));
        beacon.setImplementation(address(0));
        assertFalse(list.isGenuine(address(nvda)));
        beacon.setImplementation(makeAddr("implementation2"));
        assertTrue(list.isGenuine(address(nvda)));
        beacon.setReverts(true);
        assertFalse(list.isGenuine(address(nvda)));
    }

    function test_isGenuine_failsClosedOnShortReturn() public {
        StockTokenAllowList l =
            new StockTokenAllowList(address(new MockBeaconShortReturn()), address(nvda).codehash, timelock);
        assertFalse(l.isGenuine(address(nvda)));
    }

    function test_isGenuine_failsClosedOnDirtyAddressWord() public {
        StockTokenAllowList l =
            new StockTokenAllowList(address(new MockBeaconDirtyReturn()), address(nvda).codehash, timelock);
        assertFalse(l.isGenuine(address(nvda)));
    }

    function test_isGenuine_failsClosedOnCodelessBeacon() public {
        StockTokenAllowList l = new StockTokenAllowList(makeAddr("codelessBeacon"), address(nvda).codehash, timelock);
        assertFalse(l.isGenuine(address(nvda)));
    }

    function test_isGenuine_failsClosedOnGasBurningBeacon() public {
        StockTokenAllowList l =
            new StockTokenAllowList(address(new MockBeaconBurnsGas()), address(nvda).codehash, timelock);
        assertFalse(l.isGenuine(address(nvda)));
    }

    function test_isGenuine_toleratesCostlierBeacon() public {
        address impl = makeAddr("implementation");
        StockTokenAllowList l =
            new StockTokenAllowList(address(new MockBeaconCostly(impl)), address(nvda).codehash, timelock);
        assertTrue(l.isGenuine(address(nvda)));
    }

    function test_setAsset_onlyTimelock() public {
        vm.expectRevert(IStockTokenAllowList.NotTimelock.selector);
        list.setAsset(address(nvda), _asset(address(feed8)));
    }

    function test_setAsset_rejectsLookalike() public {
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(IStockTokenAllowList.NotGenuine.selector, address(fake)));
        list.setAsset(address(fake), _asset(address(feed8)));
    }

    function test_setAsset_rejectsBadFields() public {
        IStockTokenAllowList.Asset memory a = _asset(address(feed8));
        a.tickPrice8 = 0;
        vm.prank(timelock);
        vm.expectRevert(IStockTokenAllowList.BadAsset.selector);
        list.setAsset(address(nvda), a);

        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(IStockTokenAllowList.BadFeedDecimals.selector, uint8(18)));
        list.setAsset(address(nvda), _asset(address(feed18)));
    }

    function test_setAsset_volBpsBounds() public {
        IStockTokenAllowList.Asset memory a = _asset(address(feed8));
        a.volBps = 24;
        vm.prank(timelock);
        vm.expectRevert(IStockTokenAllowList.BadAsset.selector);
        list.setAsset(address(nvda), a);
        a.volBps = 2_001;
        vm.prank(timelock);
        vm.expectRevert(IStockTokenAllowList.BadAsset.selector);
        list.setAsset(address(nvda), a);
        a.listed = false; // an unlisted asset may carry volBps 0
        a.volBps = 0;
        vm.prank(timelock);
        list.setAsset(address(nvda), a);
        a.listed = true;
        a.volBps = 2_000;
        vm.prank(timelock);
        list.setAsset(address(nvda), a);
        assertEq(list.asset(address(nvda)).volBps, 2_000);
    }

    function test_setAsset_rejectsCodelessFeed() public {
        vm.prank(timelock);
        vm.expectRevert(IStockTokenAllowList.BadAsset.selector);
        list.setAsset(address(nvda), _asset(address(0)));

        vm.prank(timelock);
        vm.expectRevert(IStockTokenAllowList.BadAsset.selector);
        list.setAsset(address(nvda), _asset(makeAddr("eoaFeed")));
    }

    function test_setAsset_storesAndEmits() public {
        IStockTokenAllowList.Asset memory a = _asset(address(feed8));
        vm.expectEmit(true, false, false, true);
        emit IStockTokenAllowList.AssetSet(address(nvda), a);
        vm.prank(timelock);
        list.setAsset(address(nvda), a);
        IStockTokenAllowList.Asset memory got = list.asset(address(nvda));
        assertEq(got.tieBandBps, 50);
        assertEq(got.clFeed, address(feed8));
        assertEq(got.tickPrice8, 50_000_000);
        assertEq(got.budgetRange, 2_000e6);
        assertTrue(got.listed);
        assertEq(list.asset(address(spy)).clFeed, address(0));
    }

    function test_setAsset_tieBandBounds() public {
        IStockTokenAllowList.Asset memory a = _asset(address(feed8));
        uint16[2] memory bad = [uint16(24), 201];
        for (uint256 i; i < 2; ++i) {
            a.tieBandBps = bad[i];
            vm.prank(timelock);
            vm.expectRevert(IStockTokenAllowList.BadAsset.selector);
            list.setAsset(address(nvda), a);
        }
        uint16[2] memory good = [uint16(25), 200];
        for (uint256 i; i < 2; ++i) {
            a.tieBandBps = good[i];
            vm.prank(timelock);
            list.setAsset(address(nvda), a);
            assertEq(list.asset(address(nvda)).tieBandBps, good[i]);
        }
    }

    function test_setAsset_requiresALivePositiveAnswer() public {
        MockProxy empty = new MockProxy(8, "RHNVDA / USD");
        vm.prank(timelock);
        vm.expectRevert(IStockTokenAllowList.BadAsset.selector);
        list.setAsset(address(nvda), _asset(address(empty))); // no round: answer 0
        empty.push(-1, block.timestamp);
        vm.prank(timelock);
        vm.expectRevert(IStockTokenAllowList.BadAsset.selector);
        list.setAsset(address(nvda), _asset(address(empty)));
        empty.setRevertAll(true);
        vm.prank(timelock);
        vm.expectRevert(IStockTokenAllowList.BadAsset.selector);
        list.setAsset(address(nvda), _asset(address(empty))); // a reverting read
    }

    /// C16: the 4663 aggregators answer direct reads (DualAggregator 1.0.0, not access-gated), so an aggregator address
    /// passes the live-answer check; the proxy-shape check refuses it (no phaseId()). Its proxy is accepted.
    function test_setAsset_rejectsAnAggregatorAddress_acceptsItsProxy() public {
        MockProxy p = new MockProxy(8, "RHNVDA / USD");
        p.push(18_812_000_000, block.timestamp);
        address agg = p.aggregator(); // read first: prank and expectRevert apply to the next call
        (, int256 direct,,,) = MockAggregator(agg).latestRoundData();
        assertGt(direct, 0, "the aggregator answers a direct read");
        vm.prank(timelock);
        vm.expectRevert(IStockTokenAllowList.BadAsset.selector);
        list.setAsset(address(nvda), _asset(agg));
        vm.prank(timelock);
        list.setAsset(address(nvda), _asset(address(p)));
        assertEq(list.asset(address(nvda)).clFeed, address(p));
    }

    /// The shape: phaseId() and aggregator() answer non-zero, and phaseAggregators(phaseId()) is aggregator(). Each
    /// way of missing it is BadAsset, though the feed answers a live 8-decimal round.
    function test_setAsset_rejectsAFeedWithoutTheProxyShape() public {
        MockShapedFeed s = new MockShapedFeed();
        vm.prank(timelock);
        list.setAsset(address(nvda), _asset(address(s))); // the default shape passes
        address agg = s.aggregator();

        s.setAggregator(makeAddr("another aggregator")); // phaseAggregators(phaseId()) != aggregator()
        _expectBadAsset(address(s));
        s.setAggregator(address(0));
        s.setPhaseAggregator(1, address(0));
        _expectBadAsset(address(s)); // a zero aggregator, even where the phase maps to zero too
        s.setAggregator(agg);
        s.setPhaseAggregator(1, agg);
        s.setPhaseId(0);
        _expectBadAsset(address(s));
        s.setPhaseId(1);
        s.setReverts(true, false);
        _expectBadAsset(address(s)); // aggregator() reverts
        s.setReverts(false, true);
        _expectBadAsset(address(s)); // phaseAggregators() reverts
        s.setReverts(false, false);
        vm.prank(timelock);
        list.setAsset(address(nvda), _asset(address(s)));
    }

    function _expectBadAsset(address feed) internal {
        vm.prank(timelock);
        vm.expectRevert(IStockTokenAllowList.BadAsset.selector);
        list.setAsset(address(nvda), _asset(feed));
    }
}

/// @notice A feed with the proxy views set by hand, to miss the EACAggregatorProxy shape one way at a time. It always
///         answers a live 8-decimal round.
contract MockShapedFeed {
    uint8 public constant decimals = 8;
    uint16 public phaseId = 1;
    address internal _aggregator = address(0xA66);
    mapping(uint16 => address) internal _phaseAggregators;
    bool internal _revertAggregator;
    bool internal _revertPhaseAggregators;

    constructor() {
        _phaseAggregators[1] = _aggregator;
    }

    function setPhaseId(uint16 p) external {
        phaseId = p;
    }

    function setAggregator(address a) external {
        _aggregator = a;
    }

    function setPhaseAggregator(uint16 p, address a) external {
        _phaseAggregators[p] = a;
    }

    function setReverts(bool aggregator_, bool phaseAggregators_) external {
        (_revertAggregator, _revertPhaseAggregators) = (aggregator_, phaseAggregators_);
    }

    function aggregator() external view returns (address) {
        require(!_revertAggregator, "no aggregator");
        return _aggregator;
    }

    function phaseAggregators(uint16 p) external view returns (address) {
        require(!_revertPhaseAggregators, "no phases");
        return _phaseAggregators[p];
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (uint80((uint256(phaseId) << 64) | 1), 18_812_000_000, block.timestamp, block.timestamp, 1);
    }
}
