// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {ClsrStaking} from "../src/ClsrStaking.sol";
import {ClsrToken} from "../src/ClsrToken.sol";
import {LMSRMarket} from "../src/LMSRMarket.sol";
import {IMarketFactory} from "../src/interfaces/IMarketFactory.sol";
import {MarketFixture} from "./utils/MarketFixture.sol";
import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";
import {LibClone} from "solady/utils/LibClone.sol";

/// @notice The real market reads the real staking contract: a mature top-tier stake cuts the base fee by 30%.
contract ClsrStakingMarketTest is MarketFixture {
    function test_realStaking_discountsTheBaseFee() public {
        ClsrToken clsr = new ClsrToken(1_000_000e18, address(this));
        ClsrStaking st = new ClsrStaking(address(clsr), address(this)); // this test is the timelock
        uint256[3] memory t = [uint256(100e18), 1_000e18, 10_000e18];
        st.setTiers(t);
        clsr.transfer(alice, 10_000e18);

        vm.warp(CREATED - 8 days); // stake well before the market's day
        vm.prank(alice);
        clsr.approve(address(st), type(uint256).max);
        vm.prank(alice);
        st.stake(10_000e18);
        vm.warp(CREATED + 60); // before the ramp: the fee is the base fee only
        assertEq(st.discountBps(alice), 3_000);

        LMSRMarket m = LMSRMarket(LibClone.clone(address(impl)));
        pool.allocate(address(m), BUDGET);
        usdg.mint(address(m), BUDGET);
        m.initialize(
            _config(IMarketFactory.Kind.ABOVE, _uniform(2), BUDGET), address(pool), oracle, router, address(st)
        );

        (uint256 gA, uint256 fA) = m.quoteBuy(1, 10e6, alice);
        (uint256 gB, uint256 fB) = m.quoteBuy(1, 10e6, bob);
        assertEq(gA, gB);
        assertEq(fA, FixedPointMathLib.mulDivUp(gA, 50 * 7_000, 1e8), "base 50 bps x (1 - 30%)");
        assertEq(fB, FixedPointMathLib.mulDivUp(gB, 50 * 10_000, 1e8), "no stake: full base fee");

        usdg.mint(alice, 1_000e6);
        vm.prank(alice);
        usdg.approve(address(m), type(uint256).max);
        vm.prank(alice);
        uint256 total = m.buy(1, 10e6, type(uint256).max, type(uint64).max, address(0));
        assertEq(total, gA + fA);
    }
}
