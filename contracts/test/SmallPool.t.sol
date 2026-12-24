// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {HousePool} from "../src/HousePool.sol";
import {LMSRMarket} from "../src/LMSRMarket.sol";
import {ILMSRMarket} from "../src/interfaces/ILMSRMarket.sol";
import {IMarketFactory} from "../src/interfaces/IMarketFactory.sol";
import {IStockTokenAllowList} from "../src/interfaces/IStockTokenAllowList.sol";
import {PriorMath} from "../src/lib/PriorMath.sol";
import {StrikeMath} from "../src/lib/StrikeMath.sol";
import {MockStockToken} from "./mocks/MockStockToken.sol";
import {PoolFixture} from "./utils/PoolFixture.sol";

/// @notice The launch of 2026-12-28 as it is configured (settlement spec C42): a pool of 100 USDG, NVDA, TSLA and PLTR
///         with one market each on the price at listing, 3 USDG a market, bounties of cents, with the real contracts.
contract SmallPoolTest is PoolFixture {
    MockStockToken internal tsla;
    MockStockToken internal pltr;

    constructor() {
        (BUDGET, SEED, MAX_BUDGET_BPS) = (3e6, 100e6, 500);
    }

    function setUp() public override {
        super.setUp();
        tsla = new MockStockToken(1e18);
        pltr = new MockStockToken(1e18);
        IStockTokenAllowList.Asset memory a = _asset(true, BUDGET);
        vm.startPrank(timelock);
        factory.setTemplate(new int16[](1), new int16[](0)); // one strike at the price
        factory.setFees(25, 250);
        factory.setListingBounty(10_000);
        so.setBounties(20_000, 10_000);
        hp.setLimits(500, 2_000, 25);
        a.volBps = 380;
        allowList.setAsset(address(tsla), a);
        a.volBps = 410;
        allowList.setAsset(address(pltr), a);
        vm.stopPrank();
        usdg.mint(address(this), 5e6);
        usdg.approve(address(fr), 5e6);
        fr.fundBounty(5e6);
    }

    function _tokens() internal view returns (address[3] memory) {
        return [address(nvda), address(tsla), address(pltr)];
    }

    /// @dev All three stocks for `dayId`, from the feed's last round.
    function _listThree(uint32 dayId) internal returns (address[] memory mk) {
        mk = new address[](3);
        for (uint256 i; i < 3; ++i) {
            vm.prank(lister);
            address[] memory one = factory.listDay(_tokens()[i], dayId);
            assertEq(one.length, 1, "one market a stock");
            mk[i] = one[0];
        }
        _fund(mk);
    }

    function _friday() internal returns (address[] memory) {
        vm.warp(FRI_OPEN - 3 hours);
        _post(NVDA_PRICE);
        return _listThree(FRI);
    }

    function _buy(address m, address who, uint8 k, uint256 sh) internal returns (uint256) {
        vm.prank(who);
        return LMSRMarket(m).buy(k, sh, type(uint256).max, type(uint64).max, address(0));
    }

    /// @dev Buys outcome k in small steps until its price reaches `target`; answers what it cost.
    function _pushTo(address m, address who, uint8 k, uint256 target) internal returns (uint256 paid) {
        uint256 step = LMSRMarket(m).config().bWad / 1e12 / 50;
        while (LMSRMarket(m).prices()[k] < target) {
            paid += _buy(m, who, k, step);
        }
    }

    function _settleThree(int256 close8) internal {
        uint80 rid = _roundAt(close8, FC - 60);
        vm.warp(FS);
        for (uint256 i; i < 3; ++i) {
            vm.startPrank(keeper);
            so.settleClose(_tokens()[i], FRI, rid);
            so.settleMarkets(_tokens()[i], FRI, 0, 1);
            vm.stopPrank();
        }
    }

    function _sweepThree(address[] memory mk) internal {
        for (uint256 i; i < 3; ++i) {
            fr.distribute(mk[i]);
            LMSRMarket(mk[i]).sweep();
        }
    }

    // ------------------------------------------------------------ a day

    /// List, trade a few USDG, settle, claim, distribute, sweep, take the bounties, list the next day.
    function test_launchDay() public {
        address[] memory mk = _friday();
        assertEq(hp.reserved(), 9e6);
        for (uint256 i; i < 3; ++i) {
            ILMSRMarket.Config memory c = LMSRMarket(mk[i]).config();
            assertGt(c.bWad, 4e18, "b of about 4 shares");
            assertLt(c.bWad, 4.5e18);
        }
        LMSRMarket m = LMSRMarket(mk[0]);
        assertApproxEqAbs(m.prices()[1], 5e17, 3e16, "about even");

        uint256 paid = _buy(mk[0], alice, 1, 2e6);
        emit log_named_uint("2 shares cost, base units", paid);
        emit log_named_uint("price after, WAD", m.prices()[1]);
        _buy(mk[0], bob, 0, 1e6);
        _buy(mk[1], bob, 0, 3e6);
        _buy(mk[2], alice, 1, 1); // one base unit
        assertEq(hp.tradedLiveMarkets(), 3);

        _settleThree(NVDA_PRICE * 102 / 100);
        assertEq(m.claim(alice), 2e6);
        assertEq(m.claim(bob), 0);
        assertEq(LMSRMarket(mk[1]).claim(bob), 0);
        assertEq(LMSRMarket(mk[2]).claim(alice), 1);
        _sweepThree(mk);
        for (uint256 i; i < 3; ++i) {
            assertEq(usdg.balanceOf(mk[i]), 0, "every market is empty to the unit");
        }
        assertEq(hp.reserved(), 0);
        assertEq(hp.sumWorst(), 0);
        assertGe(hp.navInstant(), 91e6, "a day costs 9 USDG at most");
        assertEq(usdg.balanceOf(address(hp)), hp.freeCash());

        fr.claimBounty(lister);
        fr.claimBounty(keeper);
        assertEq(usdg.balanceOf(lister), 30_000, "three listings");
        assertEq(usdg.balanceOf(keeper), 90_000, "three closes and three batches");
        assertEq(_listThree(MON).length, 3, "the next day lists");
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
        for (uint256 i; i < 3; ++i) {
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
        _settleThree(NVDA_PRICE * 105 / 100);
        _sweepThree(mk);
        worth = d * hp.navInstant() / hp.totalSupply();
        hp.processQueue(5);
        assertEq(usdg.balanceOf(dave), worth);
        assertLt(worth, 1_000e6, "a loss is shared");
        assertGt(worth, 991e6, "and no more than the day's budgets");
        assertGe(hp.navInstant(), 91e6, "the team's part bears no more than its own");
    }

    /// Ties give the pool its budgets back, so nobody who holds shares loses on them.
    function test_othersJoin_tieCostsThemNothing() public {
        vm.prank(timelock);
        hp.setDepositCap(10_000e6);
        address carol = makeAddr("carol");
        uint256 c = _joins(carol, 9_900e6);
        address[] memory mk = _friday();
        for (uint256 i; i < 3; ++i) {
            _pushTo(mk[i], alice, 1, 95e16);
        }
        _settleThree(NVDA_PRICE);
        for (uint256 i; i < 3; ++i) {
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

    /// 60 USDG carry a market of 3 (5%). Under it nothing is fixed, and a deposit opens the day.
    function test_listsDownTo60_underItTheDayStaysListable() public {
        vm.warp(FRI_OPEN - 3 hours);
        _post(NVDA_PRICE);
        _lose(40e6 + 1);
        assertEq(hp.navInstant(), 60e6 - 1);
        vm.prank(lister);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.NoMarketsOpened.selector, address(nvda), FRI));
        factory.listDay(address(nvda), FRI);
        assertEq(factory.dayInfo(address(nvda), FRI).createdTs, 0, "nothing is fixed");
        _lpDeposit(seeder, 1);
        _listThree(FRI);
        assertEq(hp.navInstant(), 60e6);
        assertEq(hp.reserved(), 9e6);
    }

    /// Three markets lost whole, from 69 USDG: the next day still lists.
    function test_worstDayFrom69_theNextDayLists() public {
        vm.warp(FRI_OPEN - 3 hours);
        _post(NVDA_PRICE);
        _lose(31e6);
        address[] memory mk = _listThree(FRI);
        for (uint256 i; i < 3; ++i) {
            _pushTo(mk[i], alice, 1, 99e16);
        }
        assertLt(hp.navInstant(), 61e6, "the marks count nearly the whole budgets as lost");
        assertGe(hp.navInstant(), 60e6);
        _settleThree(NVDA_PRICE * 110 / 100);
        _sweepThree(mk);
        assertGe(hp.navInstant(), 60e6);
        _listThree(MON);
    }

    /// A settled day that nobody traded and nobody swept leaves room for the next one: 18 of 100 USDG are reserved.
    function test_unsweptDay_leavesRoomForTheNext() public {
        _friday();
        _settleThree(NVDA_PRICE);
        _listThree(MON);
        assertEq(hp.reserved(), 18e6);
    }

    /// Trades on the first two stocks lower the pool's value before the third is listed. From 66 USDG they cannot stop it.
    function test_pushedMarks_cannotStopTheLastStock() public {
        vm.warp(FRI_OPEN - 3 hours);
        _post(NVDA_PRICE);
        _lose(34e6);
        for (uint256 i; i < 2; ++i) {
            vm.prank(lister);
            address[] memory one = _fund(factory.listDay(_tokens()[i], FRI));
            _pushTo(one[0], alice, 1, 99e16);
        }
        vm.prank(lister);
        assertTrue(factory.listDay(address(pltr), FRI)[0] != address(0));
    }

    /// Every price from 5 to 5,000 USD opens the one market, for each launch stock, and from 50 USD b is 3.5 shares or
    /// more.
    function testFuzz_everyPriceOpens(uint256 ref, uint8 which) public pure {
        int256 ref8 = int256(bound(ref, 5e8, 5_000e8));
        uint16[3] memory vol = [uint16(300), 380, 410];
        int64[] memory strike = StrikeMath.positional(ref8, new int16[](1), TICK);
        uint256[] memory prior = PriorMath.floorNormalize(PriorMath.raw(ref8, strike, vol[which % 3]));
        uint256 b = PriorMath.liquidity(3e6, prior);
        assertGt(b, 0);
        if (ref8 >= 50e8) assertGe(b, 3.5e6);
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
    function testFuzz_feesOfUnits_distribute(uint256 a, uint256 b) public {
        address[] memory mk = _friday();
        address who = makeAddr("builder");
        vm.prank(alice);
        LMSRMarket(mk[0]).buy(1, bound(a, 1, 1e5), type(uint256).max, type(uint64).max, who);
        _buy(mk[0], bob, 0, bound(b, 1, 1e5));
        uint256 fees = LMSRMarket(mk[0]).feeEscrow();
        uint256 pot = LMSRMarket(mk[0]).builderFeesTotal() * 500 / 10_000;
        _settleThree(NVDA_PRICE * 102 / 100);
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
        assertGt(paid, 10e6);
        assertLt(paid, 20e6);
        _pushTo(mk[1], alice, 0, 98e16);
        _settleThree(NVDA_PRICE * 98 / 100); // under the strike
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
