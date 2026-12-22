// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {HousePool} from "../src/HousePool.sol";
import {IHousePool} from "../src/interfaces/IHousePool.sol";
import {ILMSRMarket} from "../src/interfaces/ILMSRMarket.sol";
import {IUSDG} from "../src/interfaces/external/IUSDG.sol";
import {MockUSDG} from "./mocks/MockUSDG.sol";
import {StubPoolMarket} from "./mocks/StubPoolMarket.sol";
import {PoolUnitFixture} from "./utils/PoolUnitFixture.sol";
import {StdStorage, stdStorage} from "forge-std/Test.sol";
import {SafeTransferLib} from "solady/utils/SafeTransferLib.sol";

contract HousePoolTest is PoolUnitFixture {
    using stdStorage for StdStorage;

    uint64 internal constant HALT = T0 + 1 days;
    uint256 internal constant SIGNER_PK = DEPOSITOR_PK;
    uint256 internal constant VA = T0 - 1;
    uint256 internal constant VB = T0 + 1 hours;
    address internal relayer = makeAddr("relayer");

    struct Auth {
        address from;
        uint256 assets;
        address receiver;
        uint256 minShares;
        bytes32 salt;
    }

    // ------------------------------------------------------------ construction

    function test_metadataAndDefaults() public view {
        assertEq(hp.name(), "Closari LP");
        assertEq(hp.symbol(), "CLSR-LP");
        assertEq(hp.decimals(), 6);
        (uint16 a, uint16 b, uint16 c) = hp.limits();
        assertEq(a, 75);
        assertEq(b, 4_000);
        assertEq(c, 25);
        assertEq(hp.freezeFrom(), type(uint64).max);
        assertEq(hp.windowOpenedAt(), T0);
        assertEq(hp.queuedAssetsEstimate(), 0);
        assertFalse(hp.maturedQueuePending());
        assertEq(hp.allowance(lp1, 0x000000000022D473030F116dDEE9F6B43aC78BA3), 0);
    }

    function test_constructorRejectsZero() public {
        vm.expectRevert(HousePool.ZeroAddress.selector);
        new HousePool(address(0), router, factory, timelock, depositor);
        vm.expectRevert(HousePool.ZeroAddress.selector);
        new HousePool(address(usdg), address(0), factory, timelock, depositor);
        vm.expectRevert(HousePool.ZeroAddress.selector);
        new HousePool(address(usdg), router, address(0), timelock, depositor);
        vm.expectRevert(HousePool.ZeroAddress.selector);
        new HousePool(address(usdg), router, factory, address(0), depositor);
        vm.expectRevert(HousePool.ZeroAddress.selector);
        new HousePool(address(usdg), router, factory, timelock, address(0));
    }

    // ------------------------------------------------------------ deposits and pricing

    function test_firstDeposit_deadShares() public {
        uint256 s = _deposit(lp1, 10_000e6);
        assertEq(s, 10_000e6 - 1_000);
        assertEq(hp.balanceOf(hp.DEAD()), 1_000);
        assertEq(hp.totalSupply(), 10_000e6);
        assertEq(hp.freeCash(), 10_000e6);
    }

    function test_firstDeposit_tooSmall() public {
        usdg.mint(depositor, 1_000);
        vm.prank(depositor);
        usdg.approve(address(hp), 1_000);
        vm.prank(depositor);
        vm.expectRevert(IHousePool.FirstDepositTooSmall.selector);
        hp.deposit(1_000, lp1, 0);
    }

    function test_deposit_emits() public {
        usdg.mint(depositor, 5_000e6);
        vm.prank(depositor);
        usdg.approve(address(hp), 5_000e6);
        vm.expectEmit(true, true, false, true, address(hp));
        emit IHousePool.Deposit(depositor, lp2, 5_000e6, 5_000e6 - 1_000);
        vm.prank(depositor);
        hp.deposit(5_000e6, lp2, 0);
        gDeposited += 5_000e6;
        _checkLedger();
    }

    function test_deposit_argumentChecks() public {
        vm.startPrank(depositor);
        vm.expectRevert(IHousePool.ZeroAmount.selector);
        hp.deposit(0, lp1, 0);
        vm.expectRevert(HousePool.ZeroAddress.selector);
        hp.deposit(1e6, address(0), 0);
        vm.stopPrank();
        _deposit(lp1, 10_000e6);
        usdg.mint(depositor, 1e6);
        vm.prank(depositor);
        usdg.approve(address(hp), 1e6);
        vm.prank(depositor);
        vm.expectRevert(IHousePool.Slippage.selector);
        hp.deposit(1e6, lp2, 1e6 + 1);
    }

    function test_deposit_zeroShares_reverts() public {
        _deposit(lp1, 10_000e6);
        _addFees(30_000e6); // 4 base units of value per share: 3 base units buy 0 shares
        usdg.mint(depositor, 3);
        vm.prank(depositor);
        usdg.approve(address(hp), 3);
        vm.prank(depositor);
        vm.expectRevert(IHousePool.Slippage.selector);
        hp.deposit(3, lp2, 0);
    }

    function test_deposit_poolInsolvent() public {
        _deposit(lp1, 10_000e6);
        stdstore.target(address(hp)).sig("freeCash()").checked_write(uint256(0));
        usdg.mint(depositor, 1e6);
        vm.prank(depositor);
        usdg.approve(address(hp), 1e6);
        vm.prank(depositor);
        vm.expectRevert(IHousePool.PoolInsolvent.selector);
        hp.deposit(1e6, lp2, 0);
    }

    function test_twoPrices_depositAtBest_withdrawAtWorst() public {
        _deposit(lp1, 100_000e6);
        StubPoolMarket m = _stub(HALT);
        _allocate(m, 750e6);
        assertEq(hp.navInstant(), hp.navDeposit(), "equal while nothing has traded");
        _mark(m, -300e6, 200e6); // worst 450, best 950
        assertEq(hp.navInstant(), 100_000e6 - 300e6);
        assertEq(hp.navDeposit(), 100_000e6 + 200e6);
        uint256 supply = hp.totalSupply();
        uint256 s = _deposit(lp2, 10_000e6);
        assertEq(s, 10_000e6 * supply / 100_200e6, "deposits price at the best-case marks");
        uint256 supply2 = hp.totalSupply();
        uint256 navI = hp.navInstant();
        uint256 out = _withdraw(lp2, s);
        uint256 gross = s * navI / supply2;
        assertEq(out, gross - (gross * 25 + 9_999) / 10_000, "instant exits price at the worst-case marks");
        assertLt(out, 10_000e6, "a round trip across the spread never gains");
    }

    function test_donation_changesNothing() public {
        _deposit(lp1, 10_000e6);
        uint256 navI = hp.navInstant();
        uint256 navD = hp.navDeposit();
        uint256 pps = _pps();
        usdg.mint(address(hp), 5_000e6); // a direct transfer, not a deposit
        assertEq(hp.navInstant(), navI);
        assertEq(hp.navDeposit(), navD);
        assertEq(_pps(), pps);
        assertEq(hp.freeCash(), 10_000e6);
        _checkLedger();
    }

    function test_inflationAttack_gainsNothing() public {
        address attacker = makeAddr("attacker");
        address victim = makeAddr("victim");
        uint256 a = _deposit(attacker, 1_001); // the smallest first deposit: 1 share, 1,000 dead
        assertEq(a, 1);
        usdg.mint(attacker, 1_000_000e6);
        vm.prank(attacker);
        usdg.transfer(address(hp), 1_000_000e6); // the donation the classic attack relies on
        uint256 v = _deposit(victim, 1_000e6);
        assertEq(v, 1_000e6, "the victim is priced off the ledger, not the balance");
        assertEq(hp.navInstant() / hp.totalSupply(), 1, "the attacker's share is still worth one base unit");
        uint256 out = _withdraw(victim, v);
        uint256 gross = 1_000e6;
        assertEq(out, gross - (gross * 25 + 9_999) / 10_000, "the victim leaves whole, exit fee aside");
    }

    // ------------------------------------------------------------ instant withdrawals

    function test_withdrawInstant_feeStays() public {
        _deposit(lp1, 10_000e6);
        _deposit(lp2, 10_000e6);
        uint256 pps = _pps();
        uint256 free0 = hp.freeCash();
        vm.expectEmit(true, true, false, true, address(hp));
        emit IHousePool.WithdrawInstant(lp2, lp2, 10_000e6, 10_000e6 - 25e6, 25e6);
        vm.prank(lp2);
        uint256 out = hp.withdrawInstant(10_000e6, lp2, 0);
        gWithdrawn += out;
        _checkLedger();
        assertEq(out, 10_000e6 - 25e6);
        assertEq(hp.freeCash(), free0 - out, "the exit fee stays in the pool");
        assertGt(_pps(), pps);
    }

    function test_withdrawInstant_checks() public {
        _deposit(lp1, 10_000e6);
        vm.prank(lp1);
        vm.expectRevert(IHousePool.ZeroAmount.selector);
        hp.withdrawInstant(0, lp1, 0);
        vm.prank(lp1);
        vm.expectRevert(HousePool.ZeroAddress.selector);
        hp.withdrawInstant(1e6, address(0), 0);
        vm.prank(lp1);
        vm.expectRevert(IHousePool.Slippage.selector);
        hp.withdrawInstant(1e6, lp1, 1e6);
    }

    function test_withdrawInstant_limitedByFreeCash() public {
        _deposit(lp1, 100_000e6);
        vm.prank(timelock);
        hp.setLimits(200, 5_000, 25);
        for (uint256 i; i < 25; ++i) {
            _allocate(_stub(HALT), 2_000e6); // 50,000 reserved, 50,000 free
        }
        vm.prank(lp1);
        vm.expectRevert(IHousePool.InsufficientFreeCash.selector);
        hp.withdrawInstant(60_000e6, lp1, 0); // 59,850 net
        _withdraw(lp1, 50_000e6); // 49,875 net
    }

    /// The caller picked the receiver and can retry: a refused payout reverts the whole exit and nothing moves.
    function test_withdrawInstant_refusedPayout_reverts() public {
        _deposit(lp1, 10_000e6);
        uint256 free0 = hp.freeCash();
        uint256 supply0 = hp.totalSupply();
        uint256 shares0 = hp.balanceOf(lp1);
        usdg.setFrozen(lp2, true);
        vm.prank(lp1);
        vm.expectRevert(abi.encodeWithSelector(MockUSDG.Frozen.selector, lp2));
        hp.withdrawInstant(5_000e6, lp2, 0);
        usdg.setPaused(true);
        vm.prank(lp1);
        vm.expectRevert(MockUSDG.Paused.selector);
        hp.withdrawInstant(5_000e6, lp1, 0);
        assertEq(hp.freeCash(), free0);
        assertEq(hp.totalSupply(), supply0);
        assertEq(hp.balanceOf(lp1), shares0);
        assertEq(hp.owedWithdrawal(lp1) + hp.owedWithdrawal(lp2), 0, "nothing deferred");
        assertEq(hp.owedTotal(), 0);
        usdg.setPaused(false);
        _withdraw(lp1, 5_000e6); // the retry is paid
        assertEq(usdg.balanceOf(lp1), 4_987_500_000);
    }

    function test_withdrawInstant_dustPaysNothing() public {
        _deposit(lp1, 10_000e6);
        vm.prank(lp1);
        hp.transfer(lp2, 1);
        uint256 out = _withdraw(lp2, 1); // gross 1, fee rounds up to 1
        assertEq(out, 0);
    }

    // ------------------------------------------------------------ market side

    function test_allocate_registersAndFunds() public {
        _deposit(lp1, 100_000e6);
        StubPoolMarket m = _stub(HALT);
        vm.expectEmit(true, false, false, true, address(hp));
        emit IHousePool.Allocated(address(m), 750e6);
        _allocate(m, 750e6);
        assertEq(usdg.balanceOf(address(m)), 750e6);
        (uint128 w, uint128 b, uint128 budget, bool live, bool traded) = hp.marketInfo(address(m));
        assertEq(w, 750e6);
        assertEq(b, 750e6);
        assertEq(budget, 750e6);
        assertTrue(live);
        assertFalse(traded);
        assertEq(hp.freeCash(), 100_000e6 - 750e6);
        assertEq(hp.navInstant(), 100_000e6, "allocation moves value, it does not change it");
    }

    function test_allocate_refusalsAreNamed() public {
        _deposit(lp1, 100_000e6);
        address m = makeAddr("m");
        vm.expectRevert(IHousePool.NotFactory.selector);
        hp.allocate(m, 1);
        vm.prank(factory);
        vm.expectRevert(IHousePool.ZeroAmount.selector);
        hp.allocate(m, 0);
        vm.prank(factory);
        vm.expectRevert(IHousePool.BudgetTooLarge.selector);
        hp.allocate(m, 750e6 + 1); // 0.75% of 100,000
        vm.prank(timelock);
        hp.setLimits(75, 100, 25); // reserved cap 1,000
        _allocate(_stub(HALT), 750e6);
        vm.prank(factory);
        vm.expectRevert(IHousePool.ReserveCapExceeded.selector);
        hp.allocate(m, 251e6);
        vm.prank(factory);
        hp.allocate(m, 250e6);
        vm.prank(factory);
        vm.expectRevert(IHousePool.AlreadyAllocated.selector);
        hp.allocate(m, 1);
    }

    /// M1 obligation 3: an out-of-gas transfer looks like empty revert data, and must stay empty.
    function test_allocate_emptyTokenRevert_staysEmpty() public {
        _deposit(lp1, 100_000e6);
        address m = makeAddr("m");
        vm.mockCallRevert(address(usdg), abi.encodeWithSelector(IUSDG.transfer.selector), "");
        vm.prank(factory);
        (bool ok, bytes memory ret) = address(hp).call(abi.encodeCall(IHousePool.allocate, (m, 750e6)));
        assertFalse(ok);
        assertEq(ret.length, 0);
    }

    function test_allocate_tokenRefusal_isBubbled() public {
        _deposit(lp1, 100_000e6);
        address m = makeAddr("m");
        usdg.setPaused(true);
        vm.prank(factory);
        vm.expectRevert(MockUSDG.Paused.selector);
        hp.allocate(m, 750e6);
    }

    function test_allocate_falseReturn_isNamed() public {
        _deposit(lp1, 100_000e6);
        address m = makeAddr("m");
        vm.mockCall(address(usdg), abi.encodeWithSelector(IUSDG.transfer.selector), abi.encode(false));
        vm.prank(factory);
        vm.expectRevert(SafeTransferLib.TransferFailed.selector);
        hp.allocate(m, 750e6);
    }

    function test_onMarkAndOnSweep_onlyLiveMarkets() public {
        vm.expectRevert(IHousePool.NotMarket.selector);
        hp.onMark(1, 1);
        vm.expectRevert(IHousePool.NotMarket.selector);
        hp.onSweep(0, 0, 0, 0);
        _deposit(lp1, 100_000e6);
        StubPoolMarket m = _stub(HALT);
        _allocate(m, 750e6);
        _sweep(m, 750e6);
        vm.expectRevert(IHousePool.NotMarket.selector);
        m.mark(1, 1);
        vm.expectRevert(IHousePool.NotMarket.selector);
        m.sweep(750e6, 0);
    }

    function test_firstMark_readsHaltOnce_freezeFromEarliest() public {
        _deposit(lp1, 100_000e6);
        StubPoolMarket a = _stub(HALT);
        StubPoolMarket b = _stub(HALT - 1 hours);
        StubPoolMarket c = _stub(HALT + 1 hours);
        _allocate(a, 750e6);
        _allocate(b, 750e6);
        _allocate(c, 750e6);
        vm.expectCall(address(a), abi.encodeCall(ILMSRMarket.config, ()), 1);
        _mark(a, -10e6, 5e6);
        _mark(a, 3e6, -1e6);
        assertEq(hp.freezeFrom(), HALT - 1_800);
        _mark(b, -1e6, 1e6);
        assertEq(hp.freezeFrom(), HALT - 1 hours - 1_800, "the earliest traded halt");
        _mark(c, -1e6, 1e6);
        assertEq(hp.freezeFrom(), HALT - 1 hours - 1_800, "a later halt does not move it");
        assertEq(hp.tradedLiveMarkets(), 3);
        (uint128 w, uint128 bb,,, bool traded) = hp.marketInfo(address(a));
        assertEq(w, 743e6);
        assertEq(bb, 754e6);
        assertTrue(traded);
    }

    function test_onSweep_resolvedWithFees_refusedFeesFirst_voidedSweeps() public {
        _deposit(lp1, 100_000e6);
        StubPoolMarket r = _stub(HALT);
        StubPoolMarket v = _stub(HALT);
        _allocate(r, 750e6);
        _allocate(v, 750e6);
        _mark(r, -1e6, 1e6);
        _mark(v, -1e6, 1e6);
        r.setFinal(ILMSRMarket.State.Resolved, 1);
        v.setFinal(ILMSRMarket.State.Voided, 5e6); // kept for the refunds, never distributed
        vm.expectRevert(HousePool.FeesFirst.selector);
        r.sweep(750e6, 0);
        (,,, bool live,) = hp.marketInfo(address(r));
        assertTrue(live, "the refused sweep changed nothing");
        _sweep(v, 750e6);
        assertEq(hp.tradedLiveMarkets(), 1, "the resolved market still holds the window shut");
        vm.warp(HALT);
        vm.prank(depositor);
        vm.expectRevert(IHousePool.DepositsFrozen.selector);
        hp.deposit(1e6, lp2, 0);
        r.setFinal(ILMSRMarket.State.Resolved, 0); // distributed
        _sweep(r, 750e6);
        assertEq(hp.tradedLiveMarkets(), 0);
        assertEq(hp.windowOpenedAt(), block.timestamp);
    }

    function test_onSweep_usesStoredMarks() public {
        _deposit(lp1, 100_000e6);
        StubPoolMarket m = _stub(HALT);
        _allocate(m, 750e6);
        _mark(m, -200e6, 100e6);
        usdg.mint(address(m), 150e6); // traders' net losses
        vm.expectEmit(true, false, false, true, address(hp));
        emit IHousePool.Swept(address(m), 750e6, 900e6);
        m.sweep(750e6, 900e6); // the stub reports last marks of 0: the pool subtracts its own 550 and 850
        gPnl += 150e6;
        _checkLedger();
        assertEq(hp.sumWorst(), 0);
        assertEq(hp.sumBest(), 0);
        assertEq(hp.reserved(), 0);
        assertEq(hp.freeCash(), 100_000e6 + 150e6);
        assertEq(hp.tradedLiveMarkets(), 0);
        assertEq(hp.windowOpenedAt(), block.timestamp);
    }

    function test_untradedSweep_keepsTheWindow() public {
        _deposit(lp1, 100_000e6);
        StubPoolMarket m = _stub(HALT);
        _allocate(m, 750e6);
        vm.warp(T0 + 1 hours);
        _sweep(m, 750e6);
        assertEq(hp.windowOpenedAt(), T0, "only the last traded sweep opens the window");
    }

    function test_depositFreeze_fromEarliestHaltUntilLastTradedSweep() public {
        _deposit(lp1, 100_000e6);
        StubPoolMarket a = _stub(HALT);
        StubPoolMarket b = _stub(HALT + 2 hours);
        StubPoolMarket u = _stub(HALT - 3 hours); // never trades
        _allocate(a, 750e6);
        _allocate(b, 750e6);
        _allocate(u, 750e6);
        _mark(a, -1e6, 1e6);
        _mark(b, -1e6, 1e6);
        vm.warp(HALT - 1_801);
        _deposit(lp2, 1_000e6);
        vm.warp(HALT - 1_800);
        usdg.mint(depositor, 1_000e6);
        vm.prank(depositor);
        usdg.approve(address(hp), 1_000e6);
        vm.prank(depositor);
        vm.expectRevert(IHousePool.DepositsFrozen.selector);
        hp.deposit(1_000e6, lp2, 0);
        _withdraw(lp1, 1_000e6); // instant exits stay open during the freeze
        _sweep(a, 760e6);
        vm.prank(depositor);
        vm.expectRevert(IHousePool.DepositsFrozen.selector);
        hp.deposit(1_000e6, lp2, 0); // one traded market is still live
        vm.warp(HALT + 1 hours);
        _sweep(b, 700e6);
        assertEq(hp.freezeFrom(), type(uint64).max);
        assertEq(hp.windowOpenedAt(), HALT + 1 hours);
        vm.prank(depositor);
        hp.deposit(1_000e6, lp2, 0); // the untraded u does not keep deposits frozen
        gDeposited += 1_000e6;
        _checkLedger();
    }

    function test_addFees_routerOnly() public {
        vm.expectRevert(IHousePool.NotRouter.selector);
        hp.addFees(1);
        _deposit(lp1, 10_000e6);
        uint256 pps = _pps();
        _addFees(1_000e6);
        assertEq(hp.freeCash(), 11_000e6);
        assertGt(_pps(), pps);
    }

    function test_setLimits() public {
        vm.expectRevert(IHousePool.NotTimelock.selector);
        hp.setLimits(1, 1, 1);
        vm.startPrank(timelock);
        vm.expectRevert(IHousePool.BadLimits.selector);
        hp.setLimits(501, 4_000, 25);
        vm.expectRevert(IHousePool.BadLimits.selector);
        hp.setLimits(75, 5_001, 25);
        vm.expectRevert(IHousePool.BadLimits.selector);
        hp.setLimits(75, 4_000, 101);
        vm.expectEmit(false, false, false, true, address(hp));
        emit IHousePool.LimitsSet(500, 5_000, 100);
        hp.setLimits(500, 5_000, 100);
        vm.stopPrank();
        (uint16 a, uint16 b, uint16 c) = hp.limits();
        assertEq(a, 500);
        assertEq(b, 5_000);
        assertEq(c, 100);
    }

    // ------------------------------------------------------------ one depositor (M9 H3)

    function test_onlyTheDepositorDeposits() public {
        assertEq(hp.depositor(), depositor);
        address[3] memory others = [lp1, factory, timelock];
        for (uint256 i; i < 3; ++i) {
            usdg.mint(others[i], 10_000e6);
            vm.startPrank(others[i]);
            usdg.approve(address(hp), type(uint256).max);
            vm.expectRevert(HousePool.NotDepositor.selector);
            hp.deposit(10_000e6, others[i], 0);
            vm.expectRevert(HousePool.NotDepositor.selector);
            hp.deposit(10_000e6, depositor, 0); // naming the depositor as the receiver does not help
            vm.stopPrank();
        }
        assertEq(hp.totalSupply(), 0);
        _deposit(lp1, 10_000e6); // the depositor may name any receiver
        assertEq(hp.balanceOf(lp1), 10_000e6 - 1_000);
    }

    /// Whoever relays it, a signed deposit takes the USDG of `from`, so `from` has to be the depositor.
    function test_depositWithAuthorization_onlyFromTheDepositor() public {
        _deposit(lp1, 10_000e6);
        uint256 pk = 0xBAD;
        address other = vm.addr(pk);
        usdg.mint(other, 1_000e6);
        Auth memory a = Auth(other, 1_000e6, other, 0, bytes32(uint256(1)));
        (uint8 v, bytes32 r, bytes32 s) = _signAs(pk, a);
        vm.expectRevert(HousePool.NotDepositor.selector);
        _submit(a, v, r, s);
        vm.prank(depositor); // the depositor as the relayer changes nothing
        vm.expectRevert(HousePool.NotDepositor.selector);
        hp.depositWithAuthorization(a.from, a.assets, a.receiver, a.minShares, VA, VB, a.salt, v, r, s);
        assertEq(usdg.balanceOf(other), 1_000e6);
    }

    /// A relayer picks the second inside the signed window and nothing else: a price worse than `minShares`, a closed
    /// pool and an expired window all refuse, and the USDG moves only into the pool, for the signed receiver's shares.
    function test_depositWithAuthorization_relayedLate_isBounded() public {
        _deposit(lp1, 10_000e6);
        address signer = vm.addr(SIGNER_PK);
        usdg.mint(signer, 1_000e6);
        Auth memory a = Auth(signer, 1_000e6, lp2, 1_000e6, bytes32(uint256(3)));
        (uint8 v, bytes32 r, bytes32 s) = _sign(a);
        uint256 snap = vm.snapshotState();

        _addFees(1e6); // the price of a share has risen since the signature
        vm.expectRevert(IHousePool.Slippage.selector);
        _submit(a, v, r, s);
        vm.revertToState(snap);

        StubPoolMarket m = _stub(T0 + 1_800); // a traded market whose halt is near: deposits are frozen
        _allocate(m, 75e6);
        _mark(m, -1, 0);
        vm.expectRevert(IHousePool.DepositsFrozen.selector);
        _submit(a, v, r, s);
        vm.revertToState(snap);

        vm.warp(VB); // no longer before `validBefore`
        vm.expectRevert(MockUSDG.AuthorizationExpired.selector);
        _submit(a, v, r, s);
        assertEq(usdg.balanceOf(signer), 1_000e6);
    }

    /// Fees, swept markets and USDG sent to the pool mint no shares: a deposit is the only way to get new ones.
    function test_otherMoney_mintsNoShares() public {
        _deposit(lp1, 100_000e6);
        uint256 supply = hp.totalSupply();
        _addFees(1_000e6);
        StubPoolMarket m = _stub(HALT);
        _allocate(m, 750e6);
        _mark(m, -1e6, 1e6);
        _sweep(m, 900e6);
        usdg.mint(lp2, 500e6);
        vm.prank(lp2);
        usdg.transfer(address(hp), 500e6);
        assertEq(hp.totalSupply(), supply);
        assertEq(hp.freeCash(), 100_000e6 + 1_000e6 + 150e6, "a plain transfer is not booked");
    }

    // ------------------------------------------------------------ USDG sent by a plain transfer (M9 H11)

    function _gift(address from, uint256 amount) internal {
        usdg.mint(from, amount);
        vm.prank(from);
        usdg.transfer(address(hp), amount);
    }

    function _book() internal returns (uint256 amount) {
        vm.prank(depositor);
        amount = hp.bookTransfer();
        gBooked += amount;
        _checkLedger();
    }

    function test_bookTransfer_countsAPlainTransfer_mintsNothing() public {
        _deposit(lp1, 5_000e6);
        _gift(depositor, 5_000e6);
        assertEq(hp.navInstant(), 5_000e6, "a plain transfer is not booked by itself");
        address[4] memory others = [lp1, timelock, factory, router];
        for (uint256 i; i < 4; ++i) {
            vm.prank(others[i]);
            vm.expectRevert(HousePool.NotDepositor.selector);
            hp.bookTransfer();
        }
        uint256 supply = hp.totalSupply();
        vm.expectEmit(false, false, false, true, address(hp));
        emit HousePool.TransferBooked(5_000e6);
        assertEq(_book(), 5_000e6);
        assertEq(hp.navInstant(), 10_000e6);
        assertEq(hp.totalSupply(), supply);
        vm.prank(depositor);
        vm.expectRevert(IHousePool.ZeroAmount.selector); // nothing left to book
        hp.bookTransfer();
        assertGt(_withdraw(lp1, hp.balanceOf(lp1)), 9_970e6, "it belongs to the shares that exist");
    }

    /// With no shares, or only the dead ones (a test deposit was withdrawn in full), booked money would be nobody's.
    function test_bookTransfer_needsShares() public {
        _gift(depositor, 5_000e6);
        vm.prank(depositor);
        vm.expectRevert(HousePool.TooFewShares.selector);
        hp.bookTransfer();
        _deposit(lp1, 10e6);
        _withdraw(lp1, hp.balanceOf(lp1));
        assertEq(hp.totalSupply(), hp.DEAD_SHARES());
        vm.prank(depositor);
        vm.expectRevert(HousePool.TooFewShares.selector);
        hp.bookTransfer();
        _deposit(lp1, 100e6); // deposit, then book
        assertGe(hp.totalSupply(), hp.MIN_SHARES_TO_BOOK());
        assertEq(_book(), 5_000e6);
        uint256 worth = hp.balanceOf(lp1) * hp.navInstant() / hp.totalSupply();
        assertGt(worth, 5_094e6, "at most 0.1% goes to the dead shares");
    }

    /// Budgets that are out in the markets and payouts still owed are not cash, and are never booked.
    function test_bookTransfer_leavesBudgetsAndOwedPayoutsAlone() public {
        _deposit(lp1, 100_000e6);
        _allocate(_stub(HALT), 750e6);
        _request(lp1, 1_000e6);
        usdg.setFrozen(lp1, true);
        vm.warp(block.timestamp + 24 hours);
        _process(1);
        assertEq(hp.owedTotal(), 1_000e6);
        uint256 free = hp.freeCash();
        vm.prank(depositor);
        vm.expectRevert(IHousePool.ZeroAmount.selector);
        hp.bookTransfer();
        _gift(lp2, 7);
        assertEq(_book(), 7);
        assertEq(hp.freeCash(), free + 7);
        usdg.setFrozen(lp1, false);
        hp.claimWithdrawal(lp1); // the owed payout is still there
        assertEq(usdg.balanceOf(lp1), 1_000e6);
    }

    /// Deposits are closed and a request waits in the queue: booking mints no shares, so it needs no freeze, and the
    /// queued shares take their part of it like every other share.
    function test_bookTransfer_duringTheFreeze_withAQueue() public {
        _deposit(lp1, 50_000e6);
        _deposit(lp2, 50_000e6);
        StubPoolMarket m = _stub(HALT);
        _allocate(m, 750e6);
        _mark(m, -1e6, 1e6);
        _request(lp2, hp.balanceOf(lp2));
        vm.warp(HALT);
        vm.prank(depositor);
        vm.expectRevert(IHousePool.DepositsFrozen.selector);
        hp.deposit(1e6, lp1, 0);
        uint256 queued = hp.queuedAssetsEstimate();
        _gift(depositor, 10_000e6);
        _book();
        assertApproxEqAbs(hp.queuedAssetsEstimate(), queued + 5_000e6, 1);
        _sweep(m, 750e6);
        _process(1);
        assertApproxEqAbs(usdg.balanceOf(lp2), 55_000e6, 1);
    }

    /// A stranger's gift changes no price until the depositor books it, and then it only adds to the shares that exist.
    function test_strangersGift_movesNoPriceUntilBooked() public {
        _deposit(lp1, 5_000e6);
        uint256 snap = vm.snapshotState();
        uint256 plain = _deposit(lp1, 1_000e6);
        vm.revertToState(snap);
        _gift(lp3, 500e6);
        assertEq(_deposit(lp1, 1_000e6), plain, "deposit, then book: the gift does not touch the deposit's price");
        vm.revertToState(snap);

        _gift(lp3, 500e6);
        _book();
        usdg.mint(depositor, 1_000e6);
        vm.startPrank(depositor);
        usdg.approve(address(hp), 1_000e6);
        vm.expectRevert(IHousePool.Slippage.selector); // booked before it: `minShares` holds
        hp.deposit(1_000e6, lp1, plain);
        vm.stopPrank();
        _deposit(lp1, 1_000e6);
        uint256 worth = hp.balanceOf(lp1) * hp.navInstant() / hp.totalSupply();
        assertGt(worth, 6_499_990_000, "the holder has the deposits and the gift");
    }

    /// USDG's issuer can take a frozen balance. Booking never lowers the pool's cash.
    function test_bookTransfer_neverLowersTheCash() public {
        _deposit(lp1, 5_000e6);
        vm.prank(address(hp));
        usdg.transfer(address(0xdead), 100e6);
        vm.prank(depositor);
        vm.expectRevert(IHousePool.ZeroAmount.selector);
        hp.bookTransfer();
        assertEq(hp.freeCash(), 5_000e6);
    }

    /// Every market lost its budget and nothing is left: a deposit has no price, a booked transfer revives the pool.
    function test_bookTransfer_revivesAnEmptyPool() public {
        _deposit(lp1, 10_000e6);
        vm.prank(address(hp));
        usdg.transfer(address(0xdead), 10_000e6);
        stdstore.target(address(hp)).sig("freeCash()").checked_write(uint256(0));
        usdg.mint(depositor, 1_000e6);
        vm.startPrank(depositor);
        usdg.approve(address(hp), 1_000e6);
        vm.expectRevert(IHousePool.PoolInsolvent.selector);
        hp.deposit(1_000e6, lp1, 0);
        usdg.transfer(address(hp), 1_000e6);
        assertEq(hp.bookTransfer(), 1_000e6);
        vm.stopPrank();
        assertEq(hp.navInstant(), 1_000e6);
    }

    // ------------------------------------------------------------ deposits by signature

    function _sign(Auth memory a) internal view returns (uint8, bytes32, bytes32) {
        return _signAs(SIGNER_PK, a);
    }

    function _signAs(uint256 pk, Auth memory a) internal view returns (uint8, bytes32, bytes32) {
        bytes32 nonce = keccak256(abi.encode(hp.DEPOSIT_TYPEHASH(), a.from, a.assets, a.receiver, a.minShares, a.salt));
        bytes32 structHash = keccak256(
            abi.encode(usdg.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), a.from, address(hp), a.assets, VA, VB, nonce)
        );
        return vm.sign(pk, keccak256(abi.encodePacked("\x19\x01", usdg.DOMAIN_SEPARATOR(), structHash)));
    }

    function _submit(Auth memory a, uint8 v, bytes32 r, bytes32 s) internal returns (uint256) {
        vm.prank(relayer);
        return hp.depositWithAuthorization(a.from, a.assets, a.receiver, a.minShares, VA, VB, a.salt, v, r, s);
    }

    function test_depositTypehash_pinned() public view {
        assertEq(
            hp.DEPOSIT_TYPEHASH(),
            keccak256("ClosariDeposit(address from,uint256 assets,address receiver,uint256 minShares,bytes32 salt)")
        );
    }

    function test_depositWithAuthorization_mintsToTheReceiver() public {
        _deposit(lp1, 10_000e6);
        address signer = vm.addr(SIGNER_PK);
        usdg.mint(signer, 1_000e6);
        Auth memory a = Auth(signer, 1_000e6, lp2, 1_000e6, bytes32(uint256(1)));
        (uint8 v, bytes32 r, bytes32 s) = _sign(a);
        uint256 sh = _submit(a, v, r, s);
        gDeposited += 1_000e6;
        assertEq(sh, 1_000e6);
        assertEq(hp.balanceOf(lp2), 1_000e6);
        assertEq(hp.balanceOf(relayer), 0);
        assertEq(usdg.balanceOf(signer), 0);
        _checkLedger();
        vm.expectRevert(MockUSDG.AuthorizationUsed.selector);
        _submit(a, v, r, s);
    }

    /// A relayer cannot change the receiver, the minimum shares, the amount or the salt (Backend §3.7 audit fix).
    function testFuzz_depositIntentTamper(
        uint8 which,
        address otherReceiver,
        uint256 otherMin,
        uint256 otherAssets,
        bytes32 otherSalt
    ) public {
        _deposit(lp1, 10_000e6);
        address signer = vm.addr(SIGNER_PK);
        usdg.mint(signer, 2_000e6);
        Auth memory a = Auth(signer, 1_000e6, lp2, 999e6, bytes32(uint256(7)));
        (uint8 v, bytes32 r, bytes32 s) = _sign(a);
        Auth memory t = Auth(a.from, a.assets, a.receiver, a.minShares, a.salt);
        bytes4 want = MockUSDG.InvalidSignature.selector;
        which = which % 4;
        if (which == 0) {
            vm.assume(otherReceiver != a.receiver && otherReceiver != address(0));
            t.receiver = otherReceiver;
        } else if (which == 1) {
            otherMin = bound(otherMin, 0, 2_000e6);
            vm.assume(otherMin != a.minShares);
            t.minShares = otherMin;
            if (otherMin > a.assets) want = IHousePool.Slippage.selector; // priced first: 1 share per base unit
        } else if (which == 2) {
            otherAssets = bound(otherAssets, 1, 2_000e6);
            vm.assume(otherAssets != a.assets);
            t.assets = otherAssets;
            if (otherAssets < a.minShares) want = IHousePool.Slippage.selector;
        } else {
            vm.assume(otherSalt != a.salt);
            t.salt = otherSalt;
        }
        uint256 supply = hp.totalSupply();
        vm.expectRevert(want);
        _submit(t, v, r, s);
        assertEq(hp.totalSupply(), supply);
        uint256 sh = _submit(a, v, r, s); // the untampered intent still works
        gDeposited += a.assets;
        assertEq(hp.balanceOf(lp2), sh);
        _checkLedger();
    }
}
