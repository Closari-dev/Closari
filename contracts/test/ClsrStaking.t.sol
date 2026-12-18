// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {ClsrStaking} from "../src/ClsrStaking.sol";
import {ClsrToken} from "../src/ClsrToken.sol";
import {IClsrStaking} from "../src/interfaces/IClsrStaking.sol";
import {Test} from "forge-std/Test.sol";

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
        new ClsrStaking(address(0), timelock);
        vm.expectRevert(ClsrStaking.ZeroAddress.selector);
        new ClsrStaking(address(tok), address(0));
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
