// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {HousePool} from "../src/HousePool.sol";
import {LMSRMarket} from "../src/LMSRMarket.sol";
import {IHousePool} from "../src/interfaces/IHousePool.sol";
import {ILMSRMarket} from "../src/interfaces/ILMSRMarket.sol";
import {IMarketFactory} from "../src/interfaces/IMarketFactory.sol";
import {PriorMath} from "../src/lib/PriorMath.sol";
import {StrikeMath} from "../src/lib/StrikeMath.sol";
import {SmallPoolFixture} from "./utils/SmallPoolFixture.sol";

/// @notice The launch as it is configured (settlement spec C42, C46): a pool of 100 USDG, six stocks with one market each on
///         the price at listing, 2 USDG a market, bounties of cents, with the real contracts.
contract SmallPoolTest is SmallPoolFixture {
    // ------------------------------------------------------------ a day

    /// List, trade a few USDG, settle, claim, distribute, sweep, take the bounties, list the next day.
    function test_launchDay() public {
        address[] memory mk = _friday();
        assertEq(hp.reserved(), 12e6);
        for (uint256 i; i < STOCKS; ++i) {
            ILMSRMarket.Config memory c = LMSRMarket(mk[i]).config();
            assertGt(c.bWad, 2.7e18, "b of nearly 3 shares");
            assertLt(c.bWad, 3e18);
        }
        LMSRMarket m = LMSRMarket(mk[0]);
        assertApproxEqAbs(m.prices()[1], 5e17, 3e16, "about even");

        uint256 paid = _buy(mk[0], alice, 1, 2e6);
        emit log_named_uint("2 shares cost, base units", paid);
        emit log_named_uint("price after, WAD", m.prices()[1]);
        _buy(mk[0], bob, 0, 1e6);
        _buy(mk[1], bob, 0, 3e6);
        for (uint256 i = 2; i < STOCKS; ++i) {
            _buy(mk[i], alice, 1, 1); // one base unit
        }
        assertEq(hp.tradedLiveMarkets(), 6);

        _settleAll(NVDA_PRICE * 102 / 100);
        assertEq(m.claim(alice), 2e6);
        assertEq(m.claim(bob), 0);
        assertEq(LMSRMarket(mk[1]).claim(bob), 0);
        for (uint256 i = 2; i < STOCKS; ++i) {
            assertEq(LMSRMarket(mk[i]).claim(alice), 1);
        }
        _sweepAll(mk);
        for (uint256 i; i < STOCKS; ++i) {
            assertEq(usdg.balanceOf(mk[i]), 0, "every market is empty to the unit");
        }
        assertEq(hp.reserved(), 0);
        assertEq(hp.sumWorst(), 0);
        assertGe(hp.navInstant(), 88e6, "a day costs 12 USDG at most");
        assertEq(usdg.balanceOf(address(hp)), hp.freeCash());

        fr.claimBounty(lister);
        fr.claimBounty(keeper);
        assertEq(usdg.balanceOf(lister), 60_000, "six listings");
        assertEq(usdg.balanceOf(keeper), 180_000, "six closes and six batches");
        assertEq(_listAll(MON).length, 6, "the next day lists");
    }

    // ------------------------------------------------------------ others in the pool (C44)

    function _joins(address who, uint256 assets) internal returns (uint256 sh) {
        usdg.mint(who, assets);
        vm.startPrank(who);
        usdg.approve(address(hp), assets);
        sh = hp.deposit(assets, who, 0);
        vm.stopPrank();
    }

    /// The owner opens the pool to 10,000 USDG. carol and dave come in, the day costs the pool money, everybody leaves:
    /// carol at once in the evening, dave by the queue after the last sweep. Each bears the loss by their shares, and the
    /// guardian, whom the pool asks the factory for, closes deposits in between.
    function test_othersJoin_loseWithThePool_andLeave() public {
        address carol = makeAddr("carol");
        address dave = makeAddr("dave");
        usdg.mint(carol, 1e6);
        vm.prank(carol);
        vm.expectRevert(HousePool.NotDepositor.selector);
        hp.deposit(1e6, carol, 0);
        vm.prank(timelock);
        hp.setDepositCap(10_000e6);
        uint256 c = _joins(carol, 900e6);
        uint256 d = _joins(dave, 1_000e6);
        address[] memory mk = _friday();
        for (uint256 i; i < STOCKS; ++i) {
            _pushTo(mk[i], alice, 1, 95e16);
        }
        assertLt(hp.navInstant(), hp.navDeposit());
        vm.prank(guardian);
        hp.closeDeposits();
        vm.prank(carol);
        vm.expectRevert(HousePool.NotDepositor.selector);
        hp.deposit(1e6, carol, 0);

        uint256 worth = c * hp.navInstant() / hp.totalSupply();
        vm.prank(carol);
        uint256 got = hp.withdrawInstant(c, carol, 0); // the markets are open, deposits closed
        assertApproxEqAbs(got, worth * 9_975 / 10_000, 1);
        assertLt(got, 900e6);
        vm.prank(dave);
        hp.requestWithdraw(d, dave);
        _settleAll(NVDA_PRICE * 105 / 100);
        _sweepAll(mk);
        worth = d * hp.navInstant() / hp.totalSupply();
        hp.processQueue(5);
        assertEq(usdg.balanceOf(dave), worth);
        assertLt(worth, 1_000e6, "a loss is shared");
        assertGt(worth, 988e6, "and no more than the day's budgets");
        assertGe(hp.navInstant(), 88e6, "the team's part bears no more than its own");
    }

    /// Ties give the pool its budgets back, so nobody who holds shares loses on them.
    function test_othersJoin_tieCostsThemNothing() public {
        vm.prank(timelock);
        hp.setDepositCap(10_000e6);
        address carol = makeAddr("carol");
        uint256 c = _joins(carol, 9_900e6);
        address[] memory mk = _friday();
        for (uint256 i; i < STOCKS; ++i) {
            _pushTo(mk[i], alice, 1, 95e16);
        }
        _settleAll(NVDA_PRICE);
        for (uint256 i; i < STOCKS; ++i) {
            LMSRMarket(mk[i]).sweep();
        }
        assertGe(c * hp.navInstant() / hp.totalSupply(), 9_900e6);
    }

    // ------------------------------------------------------------ room in the pool

    /// @dev Takes `amount` out of the pool without a fee: what an earlier loss would have left.
    function _lose(uint256 amount) internal {
        vm.prank(timelock);
        hp.setLimits(500, 2_000, 0);
        uint256 sh = amount * hp.totalSupply() / hp.navInstant();
        vm.prank(seeder);
        hp.withdrawInstant(sh, seeder, 0);
    }

    /// 60 USDG carry the whole day: 12 are 20% of it. KNOWN: from a base unit less down to 40 only some of the stocks are
    /// listed, because each is listed by itself. The others stay listable, and a deposit opens them.
    function test_wholeDayDownTo60_underItTheLastStockWaits() public {
        vm.warp(FRI_OPEN - 3 hours);
        _post(NVDA_PRICE);
        _lose(40e6 + 1);
        assertEq(hp.navInstant(), 60e6 - 1);
        vm.startPrank(lister);
        for (uint256 i; i < 5; ++i) {
            factory.listDay(stocks[i], FRI);
        }
        vm.expectRevert(IHousePool.ReserveCapExceeded.selector);
        factory.listDay(stocks[5], FRI);
        vm.stopPrank();
        assertEq(factory.dayInfo(stocks[5], FRI).createdTs, 0, "nothing is fixed");
        _lpDeposit(seeder, 1);
        vm.prank(lister);
        factory.listDay(stocks[5], FRI);
        assertEq(hp.navInstant(), 60e6);
        assertEq(hp.reserved(), 12e6);
    }

    /// Under 40 USDG a budget of 2 is more than 5% of the pool, and no stock is listed.
    function test_under40_nothingLists() public {
        vm.warp(FRI_OPEN - 3 hours);
        _post(NVDA_PRICE);
        _lose(60e6 + 1);
        vm.prank(lister);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.NoMarketsOpened.selector, address(nvda), FRI));
        factory.listDay(address(nvda), FRI);
    }

    /// Six markets lost whole, from 72 USDG: the whole next day still lists.
    function test_worstDayFrom72_theNextDayLists() public {
        vm.warp(FRI_OPEN - 3 hours);
        _post(NVDA_PRICE);
        _lose(28e6);
        address[] memory mk = _listAll(FRI);
        for (uint256 i; i < STOCKS; ++i) {
            _pushTo(mk[i], alice, 1, 99e16);
        }
        assertLt(hp.navInstant(), 61e6, "the marks count nearly the whole budgets as lost");
        assertGe(hp.navInstant(), 60e6);
        _settleAll(NVDA_PRICE * 110 / 100);
        _sweepAll(mk);
        assertGe(hp.navInstant(), 60e6);
        _listAll(MON);
    }

    /// KNOWN: two days need 24 USDG, which are 20% of 120. So in a pool of 100 a settled day that nobody has swept leaves
    /// room for four of the six. Anybody can sweep, and then the others list.
    function test_unsweptDay_leavesRoomForFourStocksOnly() public {
        address[] memory mk = _friday();
        _settleAll(NVDA_PRICE);
        vm.startPrank(lister);
        for (uint256 i; i < 4; ++i) {
            factory.listDay(stocks[i], MON);
        }
        for (uint256 i = 4; i < STOCKS; ++i) {
            vm.expectRevert(IHousePool.ReserveCapExceeded.selector);
            factory.listDay(stocks[i], MON);
        }
        assertEq(hp.reserved(), 20e6);
        LMSRMarket(mk[0]).sweep();
        LMSRMarket(mk[1]).sweep();
        factory.listDay(stocks[4], MON);
        factory.listDay(stocks[5], MON);
        vm.stopPrank();
    }

    /// Trades on the first five stocks lower the pool's value before the last is listed. From 70 USDG they cannot stop it.
    function test_pushedMarks_cannotStopTheLastStock() public {
        vm.warp(FRI_OPEN - 3 hours);
        _post(NVDA_PRICE);
        _lose(30e6);
        for (uint256 i; i < 5; ++i) {
            vm.prank(lister);
            address[] memory one = _fund(factory.listDay(stocks[i], FRI));
            _pushTo(one[0], alice, 1, 99e16);
        }
        vm.prank(lister);
        assertTrue(factory.listDay(stocks[5], FRI)[0] != address(0));
    }

    /// Every price from 100 to 10,000 strike steps opens the one market, for each launch stock, with b of 2 shares or more:
    /// 50 to 5,000 USD at a step of 0.50, 10 to 1,000 USD at 0.10.
    function testFuzz_everyPriceOpens(uint256 ref, uint8 which) public view {
        uint256 k = which % STOCKS;
        int256 ref8 = int256(bound(ref, 100 * uint256(ticks[k]), 10_000 * uint256(ticks[k])));
        int64[] memory strike = StrikeMath.positional(ref8, new int16[](1), ticks[k]);
        uint256[] memory prior = PriorMath.floorNormalize(PriorMath.raw(ref8, strike, volBps[k]));
        uint256 b = PriorMath.liquidity(2e6, prior);
        assertGe(b, 2e6);
    }

    // ------------------------------------------------------------ cents and dust

    /// The least trade costs at least three base units and never pays anything back.
    function test_oneBaseUnit_inAndOut() public {
        address m = _friday()[0];
        for (uint256 i; i < 50; ++i) {
            assertGe(_buy(m, alice, uint8(i % 2), 1), 3, "cost rounded up, one unit on top, one unit of fee");
        }
        for (uint256 i; i < 50; ++i) {
            vm.prank(alice);
            assertEq(LMSRMarket(m).sell(uint8(i % 2), 1, 0, type(uint64).max, address(0)), 0);
        }
        assertGe(LMSRMarket(m).cash(), BUDGET);
    }

    /// Orders cut in pieces never cost less than the whole, price and fee.
    /// forge-config: default.fuzz.runs = 1000
    /// forge-config: release.fuzz.runs = 100000
    function testFuzz_splittingNeverPays(uint256 sh, uint8 parts) public {
        address m = _friday()[0];
        uint256 n = bound(parts, 2, 20);
        sh = bound(sh, 1, 5e5) * n;
        (uint256 g, uint256 f) = LMSRMarket(m).quoteBuy(1, sh, alice);
        uint256 paid;
        for (uint256 i; i < n; ++i) {
            paid += _buy(m, alice, 1, sh / n);
        }
        assertGe(paid, g + f);
    }

    /// Fees of a few units split without a revert: what rounds away goes to the pool, and the router stays solvent.
    /// forge-config: default.fuzz.runs = 1000
    /// forge-config: release.fuzz.runs = 100000
    function testFuzz_feesOfUnits_distribute(uint256 a, uint256 b) public {
        address[] memory mk = _friday();
        address who = makeAddr("builder");
        vm.prank(alice);
        LMSRMarket(mk[0]).buy(1, bound(a, 1, 1e5), type(uint256).max, type(uint64).max, who);
        _buy(mk[0], bob, 0, bound(b, 1, 1e5));
        uint256 fees = LMSRMarket(mk[0]).feeEscrow();
        uint256 pot = LMSRMarket(mk[0]).builderFeesTotal() * 500 / 10_000;
        _settleAll(NVDA_PRICE * 102 / 100);
        uint256 free = hp.freeCash();
        fr.distribute(mk[0]);
        assertEq(hp.freeCash() - free, fees - fees / 10 - fees / 20 - pot);
        fr.claimBuilder(who, mk);
        assertEq(usdg.balanceOf(who), pot);
        LMSRMarket(mk[0]).sweep();
        assertGe(usdg.balanceOf(address(fr)), fr.treasuryOwed() + fr.bountyFund() + fr.builderReserve());
    }

    // ------------------------------------------------------------ what a push costs

    /// A price is cheap to move in a market this small. The push is lost when the day settles against it, and costs the
    /// pool one budget at most when it settles for it.
    function test_push_isCheap_andCostsThePoolOneBudgetAtMost() public {
        address[] memory mk = _friday();
        uint256 paid = _pushTo(mk[0], alice, 1, 98e16);
        emit log_named_uint("push from even to 0.98, base units", paid);
        assertGt(paid, 7e6);
        assertLt(paid, 14e6);
        _pushTo(mk[1], alice, 0, 98e16);
        _settleAll(NVDA_PRICE * 98 / 100); // under the strike
        assertEq(LMSRMarket(mk[0]).claim(alice), 0, "the push on the wrong side is lost");
        assertGt(LMSRMarket(mk[1]).claim(alice), 0);
        uint256 before = hp.freeCash() + hp.reserved();
        fr.distribute(mk[1]);
        LMSRMarket(mk[1]).sweep();
        assertGe(hp.freeCash() + hp.reserved() + BUDGET, before, "one budget at most");
        fr.distribute(mk[0]);
        LMSRMarket(mk[0]).sweep();
        assertGt(hp.freeCash() + hp.reserved(), before, "the lost push stays in the pool");
    }
}
