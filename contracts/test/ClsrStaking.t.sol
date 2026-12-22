// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {ClsrStaking} from "../src/ClsrStaking.sol";
import {ClsrToken} from "../src/ClsrToken.sol";
import {IClsrStaking} from "../src/interfaces/IClsrStaking.sol";
import {MockTaxToken} from "./mocks/MockTaxToken.sol";
import {Test} from "forge-std/Test.sol";
import {ReentrancyGuardTransient} from "solady/utils/ReentrancyGuardTransient.sol";

contract ClsrStakingTest is Test {
    uint256 internal constant T1 = 1_000e18;
    uint256 internal constant T2 = 10_000e18;
    uint256 internal constant T3 = 100_000e18;

    address internal timelock = makeAddr("timelock");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");
    ClsrToken internal tok;
    ClsrStaking internal st;

    function setUp() public {
        vm.warp(1_795_000_000);
        tok = new ClsrToken(1_000_000_000e18, address(this));
        st = new ClsrStaking(address(tok), timelock);
        address[3] memory who = [alice, bob, carol];
        for (uint256 i; i < 3; ++i) {
            tok.transfer(who[i], 1_000_000e18);
            vm.prank(who[i]);
            tok.approve(address(st), type(uint256).max);
        }
    }

    function _setTiers() internal {
        uint256[3] memory t = [T1, T2, T3];
        vm.prank(timelock);
        st.setTiers(t);
    }

    function _stake(address who, uint256 amount) internal {
        vm.prank(who);
        st.stake(amount);
    }

    function _unstake(address who, uint256 amount) internal {
        vm.prank(who);
        st.unstake(amount);
    }

    function test_constructorRejectsZero() public {
        vm.expectRevert(ClsrStaking.ZeroAddress.selector);
        this.deployStaking(address(0), timelock);
        vm.expectRevert(ClsrStaking.ZeroAddress.selector);
        this.deployStaking(address(tok), address(0));
        this.deployStaking(address(tok), timelock);
    }

    /// @dev External, so that an expected revert ends this call and not the test: forge deploys with a cheatcode in tests,
    ///      and nothing after such a revert would run.
    function deployStaking(address token, address tl) external {
        new ClsrStaking(token, tl);
    }

    function test_zeroAmounts() public {
        vm.prank(alice);
        vm.expectRevert(IClsrStaking.ZeroAmount.selector);
        st.stake(0);
        vm.prank(alice);
        vm.expectRevert(IClsrStaking.ZeroAmount.selector);
        st.unstake(0);
    }

    function test_stake_pullsTokensAndEmits() public {
        vm.expectEmit(true, false, false, true, address(st));
        emit IClsrStaking.Staked(alice, 500e18);
        _stake(alice, 500e18);
        assertEq(tok.balanceOf(address(st)), 500e18);
        assertEq(tok.balanceOf(alice), 1_000_000e18 - 500e18);
    }

    function test_warmup() public {
        _stake(alice, 500e18);
        assertEq(st.matureOf(alice), 0);
        (uint256 p, uint64 since) = st.pendingOf(alice);
        assertEq(p, 500e18);
        assertEq(since, block.timestamp);
        vm.warp(block.timestamp + 7 days - 1);
        assertEq(st.matureOf(alice), 0);
        vm.warp(block.timestamp + 1);
        assertEq(st.matureOf(alice), 500e18);
        (p, since) = st.pendingOf(alice);
        assertEq(p, 0);
        assertEq(since, 0);
    }

    function test_topUp_restartsOnlyThePendingLot() public {
        _stake(alice, 500e18);
        vm.warp(block.timestamp + 7 days); // the first lot has matured
        _stake(alice, 200e18); // settles the first lot into mature, starts a new lot
        assertEq(st.matureOf(alice), 500e18);
        vm.warp(block.timestamp + 3 days);
        _stake(alice, 100e18); // a top-up while warming: the pending lot restarts
        (uint256 p, uint64 since) = st.pendingOf(alice);
        assertEq(p, 300e18);
        assertEq(since, block.timestamp);
        assertEq(st.matureOf(alice), 500e18, "mature stake untouched");
        vm.warp(block.timestamp + 7 days - 1);
        assertEq(st.matureOf(alice), 500e18);
        vm.warp(block.timestamp + 1);
        assertEq(st.matureOf(alice), 800e18);
    }

    function test_unstake_takesPendingFirst() public {
        _stake(alice, 500e18);
        vm.warp(block.timestamp + 7 days);
        _stake(alice, 200e18);
        uint64 lotStart = uint64(block.timestamp);
        uint256 bal = tok.balanceOf(alice);
        vm.warp(block.timestamp + 1 days);
        vm.expectEmit(true, false, false, true, address(st));
        emit IClsrStaking.Unstaked(alice, 150e18);
        _unstake(alice, 150e18);
        (uint256 p, uint64 since) = st.pendingOf(alice);
        assertEq(p, 50e18);
        assertEq(since, lotStart, "a partial unstake keeps the lot's clock");
        assertEq(st.matureOf(alice), 500e18);
        _unstake(alice, 100e18); // 50 from pending, then 50 from mature
        (p, since) = st.pendingOf(alice);
        assertEq(p, 0);
        assertEq(since, 0);
        assertEq(st.matureOf(alice), 450e18);
        assertEq(tok.balanceOf(alice), bal + 250e18);
        vm.prank(alice);
        vm.expectRevert(IClsrStaking.InsufficientStake.selector);
        st.unstake(450e18 + 1);
        _unstake(alice, 450e18);
        assertEq(st.matureOf(alice), 0);
        assertEq(tok.balanceOf(address(st)), 0);
    }

    function test_unstake_nothingStaked() public {
        vm.prank(bob);
        vm.expectRevert(IClsrStaking.InsufficientStake.selector);
        st.unstake(1);
    }

    function test_unsetTiers_giveZero() public {
        _stake(alice, T3 * 2);
        vm.warp(block.timestamp + 7 days);
        assertEq(st.discountBps(alice), 0);
        uint256[3] memory t = st.tiers();
        assertEq(t[0], 0);
    }

    function test_pendingStakeGivesNoDiscount() public {
        _setTiers();
        _stake(alice, T3);
        assertEq(st.discountBps(alice), 0);
        vm.warp(block.timestamp + 7 days);
        assertEq(st.discountBps(alice), 3_000);
    }

    function test_tiersByAmount_boundaries() public {
        _setTiers();
        _stake(alice, T1 - 1);
        _stake(bob, T1);
        _stake(carol, T2);
        vm.warp(block.timestamp + 7 days);
        assertEq(st.discountBps(alice), 0);
        assertEq(st.discountBps(bob), 1_000);
        assertEq(st.discountBps(carol), 2_000);
        _stake(carol, T3 - T2); // a new lot: carol keeps 2,000 until it matures
        assertEq(st.discountBps(carol), 2_000);
        vm.warp(block.timestamp + 7 days);
        assertEq(st.discountBps(carol), 3_000);
    }

    /// The discount depends only on one account's own mature stake, so splitting a stake over accounts never
    /// gives a higher tier than holding it in one.
    function test_splittingGainsNothing() public {
        _setTiers();
        _stake(alice, T3);
        _stake(bob, T3 / 2);
        _stake(carol, T3 / 2);
        vm.warp(block.timestamp + 7 days);
        assertEq(st.discountBps(alice), 3_000);
        assertEq(st.discountBps(bob), 2_000);
        assertEq(st.discountBps(carol), 2_000);
    }

    function test_setTiers_checks() public {
        uint256[3] memory t = [T1, T2, T3];
        vm.expectRevert(IClsrStaking.NotTimelock.selector);
        st.setTiers(t);
        uint256[3] memory bad = [uint256(0), T2, T3];
        vm.prank(timelock);
        vm.expectRevert(IClsrStaking.BadTiers.selector);
        st.setTiers(bad);
        bad = [T2, T2, T3];
        vm.prank(timelock);
        vm.expectRevert(IClsrStaking.BadTiers.selector);
        st.setTiers(bad);
        bad = [T1, T3, T3];
        vm.prank(timelock);
        vm.expectRevert(IClsrStaking.BadTiers.selector);
        st.setTiers(bad);
        vm.expectEmit(false, false, false, true, address(st));
        emit IClsrStaking.TiersSet(t);
        vm.prank(timelock);
        st.setTiers(t);
        uint256[3] memory got = st.tiers();
        assertEq(got[0], T1);
        assertEq(got[1], T2);
        assertEq(got[2], T3);
    }

    /// The market reads discountBps with a 50,000 gas cap (LMSRMarket.STAKING_GAS); a failure counts as 0.
    function test_discountGas_underTheMarketCap() public {
        _setTiers();
        _stake(alice, T3);
        vm.warp(block.timestamp + 7 days);
        vm.cool(address(st));
        uint256 g = gasleft();
        uint16 d = st.discountBps(alice);
        uint256 used = g - gasleft();
        assertEq(d, 3_000);
        emit log_named_uint("discountBps gas, cold storage", used);
        assertLt(used, 50_000);
        vm.cool(address(st));
        (bool ok, bytes memory ret) =
            address(st).staticcall{gas: 50_000}(abi.encodeCall(IClsrStaking.discountBps, (alice)));
        assertTrue(ok);
        assertEq(abi.decode(ret, (uint16)), 3_000);
    }
}

/// @notice $CLSR is launched outside Closari, and such a token may take a cut on transfers. Staking credits what
///         arrives, so it never owes more than it holds (M7 spec §6).
contract ClsrStakingTaxTokenTest is Test {
    address internal timelock = makeAddr("timelock");
    address[3] internal who = [makeAddr("alice"), makeAddr("bob"), makeAddr("carol")];
    MockTaxToken internal tok;
    ClsrStaking internal st;

    function setUp() public {
        vm.warp(1_795_000_000);
        tok = new MockTaxToken();
        st = new ClsrStaking(address(tok), timelock);
        for (uint256 i; i < 3; ++i) {
            tok.mint(who[i], 1_000_000e18);
            vm.prank(who[i]);
            tok.approve(address(st), type(uint256).max);
        }
    }

    function _stake(address a, uint256 amount) internal {
        vm.prank(a);
        st.stake(amount);
    }

    /// @dev What the contract owes an account: mature stake plus the lot still warming up.
    function _owed(address a) internal view returns (uint256) {
        (uint256 pending,) = st.pendingOf(a);
        return st.matureOf(a) + pending;
    }

    function _books() internal view returns (uint256) {
        return _owed(who[0]) + _owed(who[1]) + _owed(who[2]);
    }

    function test_stake_creditsWhatArrives() public {
        tok.setCut(200);
        vm.expectEmit(true, false, false, true, address(st));
        emit IClsrStaking.Staked(who[0], 980e18);
        _stake(who[0], 1_000e18);
        assertEq(_owed(who[0]), 980e18);
        assertEq(tok.balanceOf(address(st)), 980e18);
        assertEq(tok.balanceOf(who[0]), 999_000e18, "the staker pays the typed amount");
    }

    function test_everyStakerCanUnstakeAll_inEitherOrder() public {
        tok.setCut(200);
        _stake(who[0], 1_000e18);
        _stake(who[1], 300e18);
        uint256 snap = vm.snapshotState();
        for (uint256 i; i < 2; ++i) {
            for (uint256 k; k < 2; ++k) {
                address a = who[(i + k) % 2];
                uint256 owed = _owed(a);
                vm.prank(a);
                st.unstake(owed);
                assertEq(_owed(a), 0);
            }
            assertEq(tok.balanceOf(address(st)), 0, "nothing is left and nothing was missing");
            vm.revertToState(snap);
        }
    }

    function test_stake_nothingArrives_reverts() public {
        tok.setCut(10_000);
        vm.prank(who[0]);
        vm.expectRevert(IClsrStaking.ZeroAmount.selector);
        st.stake(1_000e18);
        assertEq(tok.balanceOf(who[0]), 1_000_000e18);
    }

    /// A balance that cannot be read before the transfer stops the stake. Taken as 0, it would credit the staker with
    /// everyone's tokens once the token answers again.
    function test_stake_openingReadFails_reverts() public {
        OutageToken t = new OutageToken();
        ClsrStaking s = new ClsrStaking(address(t), timelock);
        for (uint256 i; i < 2; ++i) {
            t.mint(who[i], 1_000e18);
            vm.prank(who[i]);
            t.approve(address(s), type(uint256).max);
        }
        vm.prank(who[1]);
        s.stake(500e18);
        t.setDown(true); // until the next transfer
        vm.prank(who[0]);
        vm.expectRevert("balance unavailable");
        s.stake(1_000e18);
        t.setDown(false);
        vm.prank(who[0]);
        s.stake(1_000e18);
        assertEq(t.balanceOf(address(s)), 1_500e18);
        (uint256 pending,) = s.pendingOf(who[0]);
        assertEq(pending, 1_000e18);
    }

    /// A token may raise balances while it moves an amount. The staker is credited no more than the amount asked for:
    /// the raise came on everyone's tokens, and it stays in the contract.
    function test_stake_balancesRaisedDuringTheTransfer_creditsTheAmountOnly() public {
        RaisingToken t = new RaisingToken();
        ClsrStaking s = new ClsrStaking(address(t), timelock);
        for (uint256 i; i < 2; ++i) {
            t.mint(who[i], 1_000e18);
            vm.prank(who[i]);
            t.approve(address(s), type(uint256).max);
        }
        vm.prank(who[1]);
        s.stake(500e18);
        t.setRaise(1_000); // 10%
        vm.expectEmit(true, false, false, true, address(s));
        emit IClsrStaking.Staked(who[0], 100e18);
        vm.prank(who[0]);
        s.stake(100e18);
        assertEq(t.balanceOf(address(s)), 660e18, "500 and 100, then 10% on both");
        (uint256 pending,) = s.pendingOf(who[0]);
        assertEq(pending, 100e18);
        for (uint256 i; i < 2; ++i) {
            (pending,) = s.pendingOf(who[i]);
            vm.prank(who[i]);
            s.unstake(pending);
        }
        assertEq(t.balanceOf(address(s)), 60e18, "the raise is credited to nobody");
    }

    function test_tiersFollowTheCreditedAmount() public {
        uint256[3] memory t = [uint256(1_000e18), 10_000e18, 100_000e18];
        vm.prank(timelock);
        st.setTiers(t);
        tok.setCut(200);
        _stake(who[0], 10_000e18); // 9,800 arrive: below the second tier
        _stake(who[1], 10_205e18); // 10,000.9 arrive
        vm.warp(block.timestamp + 7 days);
        assertEq(st.discountBps(who[0]), 1_000);
        assertEq(st.discountBps(who[1]), 2_000);
    }

    function test_tokensSentDirectly_areCreditedToNobody() public {
        vm.prank(who[2]);
        tok.transfer(address(st), 500e18);
        assertEq(_books(), 0);
        _stake(who[0], 100e18); // right after the gift
        assertEq(_owed(who[0]), 100e18);
        vm.prank(who[0]);
        vm.expectRevert(IClsrStaking.InsufficientStake.selector);
        st.unstake(100e18 + 1);
    }

    /// The books equal the balance less what was sent directly, after every step, whatever the cut is at that step.
    function testFuzz_booksMatchTheBalance(uint256 seed) public {
        uint256 gifts;
        for (uint256 i; i < 24; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            address a = who[r % 3];
            uint256 amount = bound(r >> 64, 1, 10_000e18);
            tok.setCut((r >> 32) % 4 == 0 ? 0 : (r >> 40) % 9_999);
            uint256 op = (r >> 8) % 8;
            if (op < 4) {
                vm.prank(a);
                try st.stake(amount) {}
                catch (bytes memory err) {
                    assertEq(bytes4(err), IClsrStaking.ZeroAmount.selector, "only a stake that brings nothing fails");
                }
            } else if (op < 6) {
                uint256 owed = _owed(a);
                if (owed != 0) {
                    vm.prank(a);
                    st.unstake(op == 4 ? owed : bound(amount, 1, owed));
                }
            } else if (op == 6) {
                uint256 before = tok.balanceOf(address(st));
                vm.prank(a);
                tok.transfer(address(st), amount);
                gifts += tok.balanceOf(address(st)) - before;
            } else {
                vm.warp(block.timestamp + (r >> 128) % 8 days);
            }
            assertEq(_books() + gifts, tok.balanceOf(address(st)));
        }
    }
}

/// @notice A token whose balances cannot be read from `setDown(true)` until the next transfer.
contract OutageToken is MockTaxToken {
    bool public down;

    function setDown(bool d) external {
        down = d;
    }

    function balanceOf(address owner) public view override returns (uint256) {
        require(!down, "balance unavailable");
        return super.balanceOf(owner);
    }

    function transferFrom(address from, address to, uint256 amount) public override returns (bool) {
        down = false;
        return super.transferFrom(from, to, amount);
    }
}

/// @notice A token that raises the receiver's whole balance at the end of a `transferFrom`.
contract RaisingToken is MockTaxToken {
    uint256 public raiseBps;

    function setRaise(uint256 bps) external {
        raiseBps = bps;
    }

    function transferFrom(address from, address to, uint256 amount) public override returns (bool) {
        super.transferFrom(from, to, amount);
        _mint(to, balanceOf(to) * raiseBps / 10_000);
        return true;
    }
}

/// @notice A token that calls the staker back in the middle of a transfer, after the balances have moved.
contract CallbackToken is MockTaxToken {
    address public hook;

    function setHook(address h) external {
        hook = h;
    }

    function transferFrom(address from, address to, uint256 amount) public override returns (bool) {
        super.transferFrom(from, to, amount);
        if (hook != address(0)) CallbackStaker(hook).onTransfer();
        return true;
    }
}

/// @notice Tries to stake and unstake from inside its own stake, and records the discount it sees there.
contract CallbackStaker {
    ClsrStaking internal st;
    uint16 public discountSeen = type(uint16).max;
    bytes4 public stakeError;
    bytes4 public unstakeError;

    constructor(ClsrStaking st_, MockTaxToken tok) {
        st = st_;
        tok.approve(address(st_), type(uint256).max);
    }

    function stake(uint256 amount) external {
        st.stake(amount);
    }

    function onTransfer() external {
        discountSeen = st.discountBps(address(this));
        try st.stake(1) {}
        catch (bytes memory e) {
            stakeError = bytes4(e);
        }
        try st.unstake(1) {}
        catch (bytes memory e) {
            unstakeError = bytes4(e);
        }
    }
}

contract ClsrStakingCallbackTest is Test {
    /// The account is written after the transfer. A callback inside the transfer can enter neither function, and the
    /// discount it reads is still the one of the old stake.
    function test_stake_callbackCannotReenter_andReadsTheOldStake() public {
        vm.warp(1_795_000_000);
        address timelock = makeAddr("timelock");
        CallbackToken tok = new CallbackToken();
        ClsrStaking st = new ClsrStaking(address(tok), timelock);
        uint256[3] memory t = [uint256(100), 200, 300];
        vm.prank(timelock);
        st.setTiers(t);
        CallbackStaker s = new CallbackStaker(st, tok);
        tok.mint(address(s), 1_000);
        s.stake(100);
        vm.warp(block.timestamp + 7 days);
        tok.setHook(address(s));
        s.stake(300);
        assertEq(s.discountSeen(), 1_000, "the old stake's tier");
        assertEq(s.stakeError(), ReentrancyGuardTransient.Reentrancy.selector);
        assertEq(s.unstakeError(), ReentrancyGuardTransient.Reentrancy.selector);
        (uint256 pending,) = st.pendingOf(address(s));
        assertEq(st.matureOf(address(s)) + pending, 400);
        assertEq(tok.balanceOf(address(st)), 400);
    }
}
