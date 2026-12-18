// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {LMSRMarket} from "../src/LMSRMarket.sol";
import {IHousePool} from "../src/interfaces/IHousePool.sol";
import {IMarketFactory} from "../src/interfaces/IMarketFactory.sol";
import {IStockTokenAllowList} from "../src/interfaces/IStockTokenAllowList.sol";
import {IUSDG} from "../src/interfaces/external/IUSDG.sol";
import {PoolFixture} from "./utils/PoolFixture.sol";
import {SafeTransferLib} from "solady/utils/SafeTransferLib.sol";

contract PoolIntegrationTest is PoolFixture {
    function test_wiring() public view {
        assertEq(address(factory.pool()), address(hp));
        assertEq(address(factory.router()), address(fr));
        assertEq(factory.staking(), address(st));
        assertEq(hp.factory(), address(factory));
        assertEq(hp.router(), address(fr));
        assertEq(hp.timelock(), timelock);
        assertEq(hp.USDG(), address(usdg));
        assertEq(address(fr.pool()), address(hp));
        assertEq(address(fr.factory()), address(factory));
        assertEq(fr.oracle(), address(so));
        assertEq(fr.treasury(), treasury);
        assertEq(address(so.router()), address(fr));
        assertEq(hp.totalSupply(), SEED);
        assertEq(hp.balanceOf(seeder), SEED - 1_000);
    }

    function test_listDay_poolFundsEveryMarket() public {
        address[] memory mk = _listAndFund();
        assertEq(mk.length, 8);
        for (uint256 i; i < 8; ++i) {
            assertEq(usdg.balanceOf(mk[i]), BUDGET);
            assertEq(LMSRMarket(mk[i]).cash(), BUDGET);
            (,, uint128 budget, bool live, bool traded) = hp.marketInfo(mk[i]);
            assertEq(budget, BUDGET);
            assertTrue(live);
            assertFalse(traded);
        }
        assertEq(hp.reserved(), 8 * uint256(BUDGET));
        assertEq(hp.freeCash(), SEED - 8 * uint256(BUDGET));
        assertEq(hp.navInstant(), SEED);
    }

    // ------------------------------------------------------------ caps: named error, factory skip (reason 3)

    function test_budgetTooLarge_factorySkipsThatMarket() public {
        vm.prank(timelock);
        allowList.setAsset(
            address(nvda),
            IStockTokenAllowList.Asset({
                pythId: PYTH_ID,
                clFeed: address(feed),
                tickPrice8: TICK,
                budgetAbove: BUDGET,
                budgetRange: 3_000e6, // above 0.75% of 300,000 (2,250)
                budgetUpDown: BUDGET,
                volBps: 300,
                listed: true
            })
        );
        address probe = makeAddr("probe");
        vm.prank(address(factory));
        vm.expectRevert(IHousePool.BudgetTooLarge.selector);
        hp.allocate(probe, 3_000e6);
        vm.warp(FRI_OPEN - 3 hours);
        bytes[] memory u = _updateNow(NVDA_PRICE);
        vm.expectEmit(true, true, false, true, address(factory));
        emit IMarketFactory.MarketSkipped(address(nvda), FRI, 6, 3);
        address[] memory mk = _listWith(FRI, u);
        assertEq(mk[6], address(0));
        for (uint256 i; i < 8; ++i) {
            if (i != 6) assertTrue(mk[i] != address(0));
        }
        assertEq(hp.reserved(), 7 * uint256(BUDGET));
    }

    function test_reserveCapExceeded_factorySkips() public {
        vm.prank(timelock);
        hp.setLimits(75, 400, 25); // 4% of 300,000 = 12,000: six budgets
        vm.warp(FRI_OPEN - 3 hours);
        bytes[] memory u = _updateNow(NVDA_PRICE);
        vm.expectEmit(true, true, false, true, address(factory));
        emit IMarketFactory.MarketSkipped(address(nvda), FRI, 6, 3);
        vm.expectEmit(true, true, false, true, address(factory));
        emit IMarketFactory.MarketSkipped(address(nvda), FRI, 7, 3);
        address[] memory mk = _listWith(FRI, u);
        assertEq(mk[6], address(0));
        assertEq(mk[7], address(0));
        assertEq(hp.reserved(), 12_000e6);
        address probe = makeAddr("probe");
        vm.prank(address(factory));
        vm.expectRevert(IHousePool.ReserveCapExceeded.selector);
        hp.allocate(probe, BUDGET);
    }

    function test_queueFirst_factorySkips() public {
        vm.warp(FRI_OPEN - 3 hours); // after the pool's deploy time, so the request is not matured
        vm.prank(seeder);
        hp.requestWithdraw(288_000e6, seeder);
        bytes[] memory u = _updateNow(NVDA_PRICE);
        vm.expectEmit(true, true, false, true, address(factory));
        emit IMarketFactory.MarketSkipped(address(nvda), FRI, 6, 3);
        vm.expectEmit(true, true, false, true, address(factory));
        emit IMarketFactory.MarketSkipped(address(nvda), FRI, 7, 3);
        address[] memory mk = _listWith(FRI, u);
        assertEq(mk[6], address(0));
        assertEq(mk[7], address(0));
        assertEq(hp.freeCash(), 288_000e6);
        address probe = makeAddr("probe");
        vm.prank(address(factory));
        vm.expectRevert(IHousePool.QueueFirst.selector);
        hp.allocate(probe, BUDGET);
    }

    /// M1 obligation 3 end to end: empty revert data from the pool's transfer fails the whole listing.
    function test_emptyTransferRevert_failsTheListing() public {
        vm.warp(FRI_OPEN - 3 hours);
        bytes[] memory u = _updateNow(NVDA_PRICE);
        vm.mockCallRevert(address(usdg), abi.encodeWithSelector(IUSDG.transfer.selector), "");
        vm.expectRevert(IMarketFactory.AllocationFailed.selector);
        _listWith(FRI, u);
    }

    function test_frozenPool_refusesEveryBudget() public {
        usdg.setFrozen(address(hp), true);
        vm.warp(FRI_OPEN - 3 hours);
        bytes[] memory u = _updateNow(NVDA_PRICE);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.NoMarketsOpened.selector, address(nvda), FRI));
        _listWith(FRI, u);
    }

    // ------------------------------------------------------------ marks and the freeze

    function test_firstTrade_readsHaltOnce_setsFreeze_gas() public {
        address[] memory mk = _listAndFund();
        vm.prank(alice);
        uint256 g = gasleft();
        LMSRMarket(mk[0]).buy(1, 10e6, type(uint256).max, type(uint64).max, address(0));
        uint256 firstBuy = g - gasleft();
        uint64 halt = LMSRMarket(mk[0]).config().haltTs;
        assertEq(hp.freezeFrom(), halt - 1_800);
        assertEq(hp.tradedLiveMarkets(), 1);
        (uint128 w,,,, bool traded) = hp.marketInfo(mk[0]);
        assertTrue(traded);
        assertEq(uint256(w), LMSRMarket(mk[0]).cash() - LMSRMarket(mk[0]).liability());
        emit log_named_uint("first buy on a market (in-test)", firstBuy);

        // The added gas of a market's first mark: its first onMark against its next one, pool and market cold.
        address m1 = mk[1];
        vm.cool(address(hp));
        vm.cool(m1);
        vm.prank(m1);
        g = gasleft();
        hp.onMark(1, 1);
        uint256 first = g - gasleft();
        vm.cool(address(hp));
        vm.cool(m1);
        vm.prank(m1);
        g = gasleft();
        hp.onMark(1, 1);
        uint256 next = g - gasleft();
        emit log_named_uint("onMark, first (reads config().haltTs)", first);
        emit log_named_uint("onMark, later", next);
        emit log_named_uint("added gas on a market's first trade", first - next);
        assertLt(first - next, 60_000);
    }

    function test_depositFreeze_realMarkets() public {
        address[] memory mk = _listAndFund();
        vm.prank(alice);
        LMSRMarket(mk[0]).buy(1, 10e6, type(uint256).max, type(uint64).max, address(0));
        vm.prank(bob);
        usdg.approve(address(hp), type(uint256).max);
        vm.warp(FC - 600 - 1_801); // haltTs = FC − 600
        vm.prank(bob);
        hp.deposit(1_000e6, bob, 0);
        vm.warp(FC - 600 - 1_800);
        vm.prank(bob);
        vm.expectRevert(IHousePool.DepositsFrozen.selector);
        hp.deposit(1_000e6, bob, 0);
        _closeAndSettleFri(NVDA_PRICE);
        vm.prank(bob);
        vm.expectRevert(IHousePool.DepositsFrozen.selector);
        hp.deposit(1_000e6, bob, 0); // settled is not enough: the last traded sweep ends the freeze
        fr.distribute(mk[0]); // a resolved market's fees reach the pool before its sweep
        LMSRMarket(mk[0]).sweep();
        assertEq(hp.tradedLiveMarkets(), 0);
        assertEq(hp.windowOpenedAt(), block.timestamp);
        vm.prank(bob);
        hp.deposit(1_000e6, bob, 0);
    }

    /// Backend §3.7: a USDG freeze of the pool makes sweep revert while trader claims are still paid.
    function test_frozenPool_sweepReverts_claimsPaid() public {
        address[] memory mk = _listAndFund();
        LMSRMarket m = LMSRMarket(mk[3]);
        vm.prank(alice);
        m.buy(1, 50e6, type(uint256).max, type(uint64).max, address(0));
        vm.prank(bob);
        m.buy(0, 20e6, type(uint256).max, type(uint64).max, address(0));
        _closeAndSettleFri(m.config().edges[0] + 100_000_000);
        uint256 ret = _returnedOf(address(m));
        assertGt(ret, 0);
        usdg.setFrozen(address(hp), true);
        vm.expectRevert(SafeTransferLib.TransferFailed.selector);
        m.sweep();
        assertEq(m.claim(alice), 50e6, "trader claims are paid while the pool is frozen");
        usdg.setFrozen(address(hp), false);
        fr.distribute(address(m));
        ret = _returnedOf(address(m));
        uint256 free0 = hp.freeCash();
        m.sweep();
        assertEq(hp.freeCash(), free0 + ret);
    }

    // ------------------------------------------------------------ the queue against listDay

    function test_maturedQueue_blocksTheNextListing_untilProcessed() public {
        address[] memory mk = _listAndFund();
        vm.prank(bob);
        usdg.approve(address(hp), type(uint256).max);
        vm.prank(bob);
        uint256 s = hp.deposit(10_000e6, bob, 0);
        vm.prank(bob);
        hp.requestWithdraw(s, bob);
        vm.prank(alice);
        LMSRMarket(mk[0]).buy(1, 10e6, type(uint256).max, type(uint64).max, address(0));
        vm.expectRevert(IHousePool.MarketsTrading.selector);
        hp.processQueue(10);
        _closeAndSettleFri(NVDA_PRICE);
        assertFalse(hp.maturedQueuePending(), "not matured before the window opens");
        fr.distribute(mk[0]);
        LMSRMarket(mk[0]).sweep(); // the only traded market: the window opens
        assertTrue(hp.maturedQueuePending());
        vm.prank(lister);
        vm.expectRevert(IMarketFactory.QueuePending.selector);
        factory.listDay(address(nvda), MON, new bytes[](0));

        vm.warp(block.timestamp + 1);
        vm.prank(seeder);
        hp.requestWithdraw(1_000e6, seeder); // inside the window: it does not block listing
        assertEq(hp.navInstant(), hp.navDeposit(), "one price in the window");
        uint256 want = s * hp.navInstant() / hp.totalSupply();
        uint256 b0 = usdg.balanceOf(bob);
        hp.processQueue(1);
        assertEq(usdg.balanceOf(bob) - b0, want);
        assertEq(hp.queueHead(), 1);
        assertFalse(hp.maturedQueuePending());
        vm.prank(lister);
        address[] memory mon = factory.listDay(address(nvda), MON, new bytes[](0));
        assertEq(mon.length, 8);
        for (uint256 i; i < mon.length; ++i) {
            assertEq(usdg.balanceOf(mon[i]), BUDGET);
        }
    }
}
