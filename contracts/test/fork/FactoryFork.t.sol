// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {ExchangeCalendar} from "../../src/ExchangeCalendar.sol";
import {MarketFactory} from "../../src/MarketFactory.sol";
import {StockTokenAllowList} from "../../src/StockTokenAllowList.sol";
import {IExchangeCalendar} from "../../src/interfaces/IExchangeCalendar.sol";
import {IMarketFactory} from "../../src/interfaces/IMarketFactory.sol";
import {IStockTokenAllowList} from "../../src/interfaces/IStockTokenAllowList.sol";
import {IStockToken} from "../../src/interfaces/external/IStockToken.sol";
import {Constants} from "../../src/lib/Constants.sol";
import {MockFeeRouter} from "../mocks/MockFeeRouter.sol";
import {MockHousePool} from "../mocks/MockHousePool.sol";
import {MockMarket} from "../mocks/MockMarket.sol";
import {MockSettlementOracle} from "../mocks/MockSettlementOracle.sol";
import {AggregatorV3Interface} from "@chainlink/AggregatorV3Interface.sol";
import {Test, console2} from "forge-std/Test.sol";

/// @notice Chain 4663: a bootstrap listing whose reference is the real NVDA proxy's latest round at the fork block
///         (Chainlink settlement spec §8 and §9 "Fork tests"). The real NVDA token and beacon; mocks for the pool,
///         router, oracle and market. Runs whenever RPC_4663 is set (FORK_BLOCK pins the block); skips otherwise.
contract FactoryForkTest is Test {
    address internal timelock = makeAddr("timelock");
    address internal guardian = makeAddr("guardian");
    bool internal enabled;
    string internal cfg;
    string internal deployments;

    function setUp() public {
        string memory rpc = vm.envOr("RPC_4663", string(""));
        enabled = bytes(rpc).length != 0;
        if (!enabled) return;
        uint256 blk = vm.envOr("FORK_BLOCK", uint256(0));
        if (blk == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, blk);
        cfg = vm.readFile(string.concat(vm.projectRoot(), "/config/assets.4663.json"));
        deployments = vm.readFile(string.concat(vm.projectRoot(), "/deployments/4663-assets.json"));
    }

    modifier onlyFork() {
        if (!enabled) vm.skip(true);
        _;
    }

    /// @dev Calendar, allow-list, pool, router, oracle, factory at consecutive nonces, as the fixtures do.
    function _deploy() internal returns (MarketFactory f, StockTokenAllowList list, ExchangeCalendar cal) {
        address impl = address(new MockMarket());
        address staking = makeAddr("staking");
        uint256 n = vm.getNonce(address(this));
        address predicted = vm.computeCreateAddress(address(this), n + 5);
        cal = new ExchangeCalendar(timelock, predicted);
        list = new StockTokenAllowList(
            vm.parseJsonAddress(deployments, ".beacon"), vm.parseJsonBytes32(deployments, ".proxyCodehash"), timelock
        );
        address pool = address(new MockHousePool());
        address router = address(new MockFeeRouter());
        address oracle = address(new MockSettlementOracle());
        f = new MarketFactory(
            MarketFactory.Params({
                calendar: address(cal),
                allowList: address(list),
                pool: pool,
                oracle: oracle,
                router: router,
                staking: staking,
                marketImpl: impl,
                timelock: timelock,
                guardian: guardian
            })
        );
        require(address(f) == predicted, "factory address prediction");
    }

    function test_bootstrapListing_againstTheRealNvdaProxy() public onlyFork {
        address token = vm.parseJsonAddress(cfg, ".assets.NVDA.token");
        address feed = vm.parseJsonAddress(cfg, ".assets.NVDA.clFeed");
        IStockToken t = IStockToken(token);
        if (t.oraclePaused() || t.newUIMultiplier() != t.uiMultiplier()) {
            console2.log("skipped: NVDA has a paused oracle or a pending multiplier change at this block");
            vm.skip(true);
        }
        (MarketFactory f, StockTokenAllowList list, ExchangeCalendar cal) = _deploy();
        uint32 dayId = _sessionAndAsset(cal, list, token, feed);

        (uint80 rid, int256 answer,, uint256 updatedAt,) = AggregatorV3Interface(feed).latestRoundData();
        if (block.timestamp - updatedAt > Constants.CL_STALE_MAX) {
            // The feeds write nothing from Friday 20:00 to Sunday 20:00 ET (spec §2): a bootstrap listing waits.
            vm.expectRevert(abi.encodeWithSelector(IMarketFactory.ReferenceStale.selector, updatedAt));
            f.listDay(token, dayId);
            console2.log("the NVDA feed is older than CL_STALE_MAX at this block: ReferenceStale, as specified");
            return;
        }
        address[] memory markets = f.listDay(token, dayId);
        assertEq(markets.length, 7);
        _assertReference(f.dayInfo(token, dayId), feed, rid, answer);
        console2.log("listed NVDA from round", uint256(rid), "answer", uint256(answer));
    }

    /// @dev Tomorrow (UTC) as a full session closing at 20:00 UTC, so the listing is never too late; NVDA listed with
    ///      the launch values.
    function _sessionAndAsset(ExchangeCalendar cal, StockTokenAllowList list, address token, address feed)
        internal
        returns (uint32 dayId)
    {
        dayId = uint32(block.timestamp / 1 days) + 1;
        uint64 closeTs = uint64(dayId) * 1 days + 72_000;
        uint32[] memory d = new uint32[](1);
        IExchangeCalendar.Session[] memory s = new IExchangeCalendar.Session[](1);
        (d[0], s[0]) = (dayId, IExchangeCalendar.Session(closeTs - 23_400, closeTs));
        vm.prank(timelock);
        cal.setSessions(d, s);
        vm.prank(timelock);
        list.setAsset(
            token,
            IStockTokenAllowList.Asset({
                clFeed: feed,
                tickPrice8: 50_000_000,
                tieBandBps: 50,
                volBps: 300,
                budgetAbove: 2_000e6,
                budgetRange: 2_000e6,
                listed: true
            })
        );
    }

    function _assertReference(IMarketFactory.DayInfo memory info, address feed, uint80 rid, int256 answer)
        internal
        pure
    {
        assertEq(info.refRoundId, rid, "the proxy's latest round");
        assertEq(info.refPrice8, answer, "token terms, never multiplied");
        assertEq(info.clFeed, feed);
        assertEq(info.tieBandBps, 50);
    }
}
