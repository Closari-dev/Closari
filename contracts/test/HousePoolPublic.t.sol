// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {HousePool} from "../src/HousePool.sol";
import {IHousePool} from "../src/interfaces/IHousePool.sol";
import {StubPoolMarket} from "./mocks/StubPoolMarket.sol";
import {PoolUnitFixture} from "./utils/PoolUnitFixture.sol";

/// @notice Everybody may deposit, up to a cap (settlement spec C44): who, how much, when it is closed, that every holder
///         gets out, and that nobody leaves with more than the share price allows.
contract HousePoolPublicTest is PoolUnitFixture {
    uint64 internal constant HALT = T0 + 12 hours;
    address internal guardian = makeAddr("guardian");
    uint256 internal seed = 300_000e6;
    uint256 internal cap = 1_000_000e6;
    uint256 internal budget = 2_000e6;

    function setUp() public override {
        super.setUp();
        vm.mockCall(factory, abi.encodeWithSignature("guardian()"), abi.encode(guardian));
        vm.prank(timelock);
        hp.setLimits(500, 5_000, 25);
        _deposit(depositor, seed);
        _open(cap);
    }

    function _open(uint256 c) internal {
        vm.prank(timelock);
        hp.setDepositCap(c);
    }

    function _give(address who, uint256 assets) internal {
        _track(who);
        usdg.mint(who, assets);
        vm.prank(who);
        usdg.approve(address(hp), type(uint256).max);
    }

    /// @dev `who` pays and gets the shares.
    function _join(address who, uint256 assets) internal returns (uint256 shares) {
        _give(who, assets);
        vm.prank(who);
        shares = hp.deposit(assets, who, 0);
        gDeposited += assets;
        _checkLedger();
    }

    function _refused(address who, uint256 assets, bytes4 why) internal {
        _give(who, assets);
        vm.prank(who);
        vm.expectRevert(why);
        hp.deposit(assets, who, 0);
    }

    function _all(address who) internal view returns (uint256) {
        return hp.balanceOf(who);
    }

    // ------------------------------------------------------------ who may deposit, and how much

    function test_closedAtFirst() public {
        HousePool fresh = new HousePool(address(usdg), router, factory, timelock, depositor);
        assertEq(fresh.depositCap(), 0);
        usdg.mint(lp1, 100e6);
        vm.startPrank(lp1);
        usdg.approve(address(fresh), 100e6);
        vm.expectRevert(HousePool.NotDepositor.selector);
        fresh.deposit(100e6, lp1, 0);
        vm.stopPrank();
    }

    function test_cap_holdsToTheUnit_andNeverForTheDepositor() public {
        _join(lp1, cap - seed);
        assertEq(hp.navDeposit(), cap);
        _refused(lp2, 1, HousePool.DepositCapReached.selector);
        _refused(lp2, type(uint128).max, HousePool.DepositCapReached.selector);
        _deposit(depositor, 1_000e6);
        assertGt(hp.navDeposit(), cap, "the depositor has no limit");
        _refused(lp2, 1, HousePool.DepositCapReached.selector);
    }

    function test_setDepositCap_timelockOnly() public {
        address[4] memory others = [guardian, depositor, factory, lp1];
        for (uint256 i; i < 4; ++i) {
            vm.prank(others[i]);
            vm.expectRevert(IHousePool.NotTimelock.selector);
            hp.setDepositCap(1);
        }
        vm.expectEmit(false, false, false, true, address(hp));
        emit HousePool.DepositCapSet(7);
        _open(7);
        assertEq(hp.depositCap(), 7);
    }

    function test_guardianCloses_atOnce_andCannotOpen() public {
        address[4] memory others = [timelock, depositor, factory, lp1];
        for (uint256 i; i < 4; ++i) {
            vm.prank(others[i]);
            vm.expectRevert(HousePool.NotGuardian.selector);
            hp.closeDeposits();
        }
        vm.expectEmit(false, false, false, true, address(hp));
        emit HousePool.DepositCapSet(0);
        vm.prank(guardian);
        hp.closeDeposits();
        _refused(lp1, 100e6, HousePool.NotDepositor.selector);
        vm.prank(guardian);
        vm.expectRevert(IHousePool.NotTimelock.selector);
        hp.setDepositCap(1);
        _deposit(depositor, 100e6); // the team can always add
        _open(cap); // what a proposal that still waited would do: the guardian cancels it
        _join(lp1, 100e6);
    }

    /// The first holder is the team, before the first deposit and again after everybody has left.
    function test_poolWithoutAHolder_startsWithTheDepositor() public {
        HousePool old = hp;
        hp = new HousePool(address(usdg), router, factory, timelock, depositor);
        _open(cap);
        _refused(lp1, 100e6, HousePool.NotDepositor.selector);
        hp = old;
        uint256 all = _all(depositor);
        _withdraw(depositor, all);
        assertEq(hp.totalSupply(), hp.DEAD_SHARES());
        _refused(lp1, 100e6, HousePool.NotDepositor.selector);
        _deposit(depositor, 100e6);
        _join(lp1, 100e6);
    }

    /// The team leaves and strangers stay: the pool goes on for them.
    function test_depositorLeaves_strangersGoOn() public {
        _join(lp1, seed);
        _withdraw(depositor, _all(depositor));
        _join(lp2, seed / 2);
        StubPoolMarket m = _stub(HALT);
        _allocate(m, budget);
        _mark(m, -int256(budget / 2), int256(budget / 2));
        _sweep(m, budget / 2);
        _withdraw(lp1, _all(lp1));
        _withdraw(lp2, _all(lp2));
        assertEq(hp.totalSupply(), hp.DEAD_SHARES());
    }

    /// Open trades raise the best case, so they can only make the room smaller.
    function test_cap_isHeldAgainstTheBestCase() public {
        StubPoolMarket m = _stub(HALT);
        _allocate(m, budget);
        _mark(m, -int256(budget), int256(budget));
        uint256 room = cap - hp.navDeposit();
        assertEq(room, cap - seed - budget);
        _refused(lp1, room + 1, HousePool.DepositCapReached.selector);
        _join(lp1, room);
    }

    uint256 internal constant STRANGER_PK = 0xA11CE;

    function _signed(uint256 assets, bytes32 salt) internal view returns (uint8 v, bytes32 r, bytes32 s) {
        address from = vm.addr(STRANGER_PK);
        bytes32 nonce = keccak256(abi.encode(hp.DEPOSIT_TYPEHASH(), from, assets, from, uint256(0), salt));
        bytes32 h = keccak256(
            abi.encode(
                usdg.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), from, address(hp), assets, 0, type(uint64).max, nonce
            )
        );
        (v, r, s) = vm.sign(STRANGER_PK, keccak256(abi.encodePacked("\x19\x01", usdg.DOMAIN_SEPARATOR(), h)));
    }

    function _submit(uint256 assets, bytes32 salt, uint8 v, bytes32 r, bytes32 s) internal {
        address from = vm.addr(STRANGER_PK);
        vm.prank(makeAddr("relayer"));
        hp.depositWithAuthorization(from, assets, from, 0, 0, type(uint64).max, salt, v, r, s);
    }

    /// A stranger's signature, relayed by another stranger: the same cap, and closed is closed.
    function test_authorization_ofAStranger() public {
        address from = vm.addr(STRANGER_PK);
        _track(from);
        usdg.mint(from, cap);
        (uint8 v, bytes32 r, bytes32 s) = _signed(cap - seed + 1, bytes32(uint256(1)));
        vm.expectRevert(HousePool.DepositCapReached.selector);
        _submit(cap - seed + 1, bytes32(uint256(1)), v, r, s);
        (v, r, s) = _signed(100e6, bytes32(uint256(2)));
        uint256 snap = vm.snapshotState();
        vm.prank(guardian);
        hp.closeDeposits();
        vm.expectRevert(HousePool.NotDepositor.selector);
        _submit(100e6, bytes32(uint256(2)), v, r, s);
        vm.revertToState(snap);
        _submit(100e6, bytes32(uint256(2)), v, r, s);
        gDeposited += 100e6;
        _checkLedger();
        assertEq(hp.balanceOf(from), 100e6);
    }

    // ------------------------------------------------------------ the least request

    function test_request_least_byValue_noExceptionForAWholeBalance() public {
        uint256 least = hp.MIN_REQUEST();
        _join(lp1, least);
        _join(lp2, least - 1);
        uint256 all = _all(lp2);
        vm.prank(lp2);
        vm.expectRevert(HousePool.RequestTooSmall.selector);
        hp.requestWithdraw(all, lp2);
        vm.prank(lp1);
        vm.expectRevert(HousePool.RequestTooSmall.selector);
        hp.requestWithdraw(least - 1, lp1); // and nobody can split
        _request(lp1, least);
        assertGt(_withdraw(lp2, all), 0, "less leaves by the instant exit");
    }

    /// A loss moves the least amount of shares up. A request made before it stays in the queue.
    function test_request_afterALoss() public {
        uint256 least = hp.MIN_REQUEST();
        _join(lp1, 2 * least);
        _request(lp1, least);
        StubPoolMarket m = _stub(HALT);
        _allocate(m, budget);
        _mark(m, -int256(budget), 0);
        vm.prank(lp1);
        vm.expectRevert(HousePool.RequestTooSmall.selector);
        hp.requestWithdraw(least, lp1);
        vm.warp(block.timestamp + 1);
        _sweep(m, 0);
        assertGt(_process(5), 0);
        _withdraw(lp1, _all(lp1));
    }

    // ------------------------------------------------------------ everybody gets out

    /// In the window after the last sweep every holder outside the queue can leave at once, however much is queued. The
    /// request of everybody else changes nothing for one who holds 1 USDG.
    function testFuzz_window_everyoneOutsideTheQueueLeaves(uint256 s, uint256 queued) public {
        _join(lp1, bound(s, 1e6, cap - seed - 2e6));
        _join(lp2, 1e6);
        _loseAndSweep(bound(s >> 128, 0, 2 * budget));
        uint256 a = _all(depositor);
        queued = bound(queued, a / 2, a);
        _request(depositor, queued);
        if (queued != a) _withdraw(depositor, a - queued);
        _withdraw(lp1, _all(lp1));
        uint256 worth = _all(lp2) * hp.navInstant() / hp.totalSupply();
        assertGe(_withdraw(lp2, _all(lp2)), worth * 9_975 / 10_000 - 1, "1 USDG leaves in full, less 0.25%");
        assertEq(hp.balanceOf(lp2), 0);
        vm.warp(block.timestamp + 1 days);
        _process(5);
        assertEq(hp.queuedShares(), 0);
        assertEq(hp.totalSupply(), hp.DEAD_SHARES());
        assertLe(hp.freeCash(), hp.navInstant());
    }

    function _loseAndSweep(uint256 returned) internal {
        StubPoolMarket m = _stub(HALT);
        _allocate(m, budget);
        _mark(m, -1, 1);
        _sweep(m, returned);
    }

    /// A budget goes out only if the free cash covers the queue as well.
    function test_fullQueue_noBudgetGoesOut() public {
        _join(lp2, 1e6);
        _request(depositor, _all(depositor)); // made in the window: due tomorrow, so it does not hold the listing
        uint256 free = 1e6 + hp.DEAD_SHARES(); // what is not queued
        vm.prank(factory);
        vm.expectRevert(IHousePool.QueueFirst.selector); // no budget goes out that the queue would need
        hp.allocate(makeAddr("m"), free + 1);
    }

    /// When the instant exit does not work: budgets are out, then others queue and take all the free cash, because the
    /// queue ranks first. The small holder waits for the evening's last sweep.
    function test_budgetsOut_thenEverybodyQueues_smallHolderWaitsForTheSweep() public {
        _join(lp2, 1e6);
        StubPoolMarket m = _stub(HALT);
        _allocate(m, budget);
        _mark(m, -1, 1);
        _request(depositor, _all(depositor));
        uint256 all = _all(lp2);
        vm.prank(lp2);
        vm.expectRevert(IHousePool.InsufficientFreeCash.selector);
        hp.withdrawInstant(all, lp2, 0);
        vm.warp(block.timestamp + 1);
        _sweep(m, budget);
        assertGt(_withdraw(lp2, all), 0, "the last sweep opens the way");
        assertGt(_process(5), 0);
    }

    /// One stranger with nearly everything asks for it all on a Friday evening, after the next day was listed. The head of
    /// the queue needs the budgets that are out, so it holds back everybody until the next day's sweeps, and no longer.
    function test_hugeRequestAtTheHead_overAWeekend() public {
        _join(lp1, cap - seed);
        _withdraw(depositor, _all(depositor) - 1e6);
        StubPoolMarket m = _stub(T0 + 60 hours);
        _allocate(m, budget);
        _request(lp1, _all(lp1));
        vm.warp(T0 + 2 days);
        assertTrue(hp.maturedQueuePending());
        assertEq(_process(5), 0, "the free cash does not cover the head");
        uint256 rest = _all(depositor);
        vm.prank(depositor);
        vm.expectRevert(IHousePool.InsufficientFreeCash.selector);
        hp.withdrawInstant(rest, depositor, 0);
        vm.warp(T0 + 67 hours);
        _sweep(m, budget);
        assertGt(_process(5), 0);
        assertGt(_withdraw(depositor, rest), 0);
    }

    /// Fees with hardly any shares left make a share dear. Whoever joins then loses one share's price at most, and
    /// `minShares` refuses even that.
    function testFuzz_fewShares_dearShares(uint256 fees, uint256 assets) public {
        _join(lp1, 1e6);
        _withdraw(depositor, _all(depositor));
        _withdraw(lp1, _all(lp1) - 1);
        _addFees(bound(fees, 1, 100e6));
        uint256 price = hp.navDeposit() / hp.totalSupply() + 1;
        assets = bound(assets, 5e6, cap / 2);
        uint256 sh = _join(lp2, assets);
        assertGe(sh * hp.navInstant() / hp.totalSupply() + price + 1, assets);
    }

    /// KNOWN (triage): markets that are pushed make a deposit dear, because it pays the best case. `minShares` from
    /// navInstant is the depositor's protection.
    function test_pushedMarks_minSharesProtects() public {
        StubPoolMarket m = _stub(HALT);
        _allocate(m, budget);
        uint256 fair = 100e6 * hp.totalSupply() / hp.navInstant();
        _mark(m, -int256(budget), int256(4 * budget));
        _give(lp1, 100e6);
        vm.prank(lp1);
        vm.expectRevert(IHousePool.Slippage.selector);
        hp.deposit(100e6, lp1, fair);
    }

    /// Closed and frozen touch deposits only.
    function test_withdrawalsWork_closedAndFrozen() public {
        _join(lp1, 1_000e6);
        StubPoolMarket m = _stub(HALT);
        _allocate(m, budget);
        _mark(m, -1e6, 1e6);
        vm.prank(guardian);
        hp.closeDeposits();
        vm.warp(HALT - 1);
        vm.prank(depositor);
        vm.expectRevert(IHousePool.DepositsFrozen.selector);
        hp.deposit(1e6, depositor, 0);
        assertGt(_withdraw(lp1, 100e6), 0);
        _request(lp1, 100e6);
        vm.warp(block.timestamp + 1);
        _sweep(m, budget);
        assertGt(_process(5), 0);
        assertGt(_withdraw(lp1, 100e6), 0);
    }

    // ------------------------------------------------------------ nobody takes from the others

    /// One stranger holds nearly everything and leaves at once: the team's part is worth no less.
    function test_giantStranger_leavesTheOthersWhole() public {
        _join(lp1, cap - seed);
        uint256 before = _all(depositor) * hp.navInstant() / hp.totalSupply();
        uint256 snap = vm.snapshotState();
        _withdraw(lp1, _all(lp1));
        assertGe(_all(depositor) * hp.navInstant() / hp.totalSupply(), before);
        vm.revertToState(snap);
        _request(lp1, _all(lp1));
        vm.warp(block.timestamp + 1 days);
        assertLe(_process(5), cap - seed);
        assertGe(_all(depositor) * hp.navInstant() / hp.totalSupply(), before);
    }

    /// Whatever the marks are, a deposit never lowers a share's price for deposits, an exit never one's value for exits,
    /// and in and out again never pays.
    function testFuzz_inAndOut_neverPays(uint256 assets, uint256 worst, uint256 best, bool instant) public {
        StubPoolMarket m = _stub(HALT);
        _allocate(m, budget);
        _mark(m, -int256(bound(worst, 0, budget)), int256(bound(best, 1, 5 * budget)));
        assets = bound(assets, 1e6, cap - hp.navDeposit());
        uint256 nav = hp.navDeposit();
        uint256 supply = hp.totalSupply();
        uint256 sh = _join(lp1, assets);
        assertGe(hp.navDeposit() * supply, nav * hp.totalSupply(), "deposit price");
        nav = hp.navInstant();
        supply = hp.totalSupply();
        if (instant || sh * nav / supply < hp.MIN_REQUEST()) {
            if (sh * nav / supply > hp.freeCash()) return;
            assertLe(_withdraw(lp1, sh), assets);
        } else {
            _request(lp1, sh);
            vm.warp(block.timestamp + 1);
            _sweep(m, budget - bound(worst, 0, budget));
            assertLe(_process(5), assets);
            return;
        }
        assertGe(hp.navInstant() * supply, nav * hp.totalSupply(), "exit value");
    }

    /// KNOWN (triage): USDG sent to the pool by a plain transfer is visible before it is booked. Who deposits in between
    /// shares in it, by the size of the deposit.
    function test_known_plainTransfer_isSharedWithWhoeverComesFirst() public {
        usdg.mint(address(hp), seed);
        uint256 sh = _join(lp1, cap - seed);
        vm.prank(depositor);
        gBooked += hp.bookTransfer();
        _checkLedger();
        uint256 worth = sh * hp.navInstant() / hp.totalSupply();
        assertGt(worth, cap - seed);
        emit log_named_uint("the stranger's part of the transfer, base units", worth - (cap - seed));
    }
}

/// @notice The launch: the team's 100 USDG, 3 USDG a market, and strangers up to 10,000, so up to 99% of the shares.
contract HousePoolPublicSmallTest is HousePoolPublicTest {
    constructor() {
        (seed, cap, budget) = (100e6, 10_000e6, 3e6);
    }
}
