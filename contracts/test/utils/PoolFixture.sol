// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {ClsrStaking} from "../../src/ClsrStaking.sol";
import {ClsrToken} from "../../src/ClsrToken.sol";
import {FeeRouter} from "../../src/FeeRouter.sol";
import {HousePool} from "../../src/HousePool.sol";
import {LMSRMarket} from "../../src/LMSRMarket.sol";
import {ISettlementOracle} from "../../src/interfaces/ISettlementOracle.sol";
import {SettlementFixture} from "./SettlementFixture.sol";

/// @notice The M3 stack (real factory, markets and oracle) with the real HousePool, FeeRouter, ClsrToken and
///         ClsrStaking (M7 spec §8). Deploy order: token, staking, then the Fixture's calendar, allow-list, pool,
///         router, oracle, factory. The pool is seeded so every default listing fits the caps.
abstract contract PoolFixture is SettlementFixture {
    uint256 internal constant SEED = 300_000e6; // 2,000 USDG budgets at 0.75% need 266,667
    uint256 internal constant CLSR_SUPPLY = 1_000_000_000e18;

    address internal treasury = makeAddr("treasury");
    address internal distributor = makeAddr("distributor");
    address internal seeder = makeAddr("seeder");

    ClsrToken internal clsr;
    ClsrStaking internal st;
    HousePool internal hp;
    FeeRouter internal fr;

    function setUp() public virtual override {
        clsr = new ClsrToken(CLSR_SUPPLY, distributor);
        st = new ClsrStaking(address(clsr), timelock);
        staking = address(st); // the factory hands it to every market
        super.setUp();
        usdg.mint(seeder, SEED);
        vm.prank(seeder);
        usdg.approve(address(hp), SEED);
        vm.prank(seeder);
        hp.deposit(SEED, seeder, 0);
    }

    /// @dev Exactly two contracts. The pool takes the router at the next nonce; the router takes the oracle that
    ///      `_deployOracle` creates next. Both take the predicted factory.
    function _deployPoolAndRouter(address predictedFactory, address predictedOracle)
        internal
        override
        returns (address, address)
    {
        address predictedRouter = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        hp = new HousePool(address(usdg), predictedRouter, predictedFactory, timelock);
        fr = new FeeRouter(address(usdg), address(hp), predictedFactory, predictedOracle, timelock, treasury);
        require(address(fr) == predictedRouter, "router address prediction");
        return (address(hp), address(fr));
    }

    function _poolFundsMarkets() internal pure override returns (bool) {
        return true;
    }

    /// @dev A tier-A open at the session open (keeper is the submitter).
    function _openFri() internal {
        if (block.timestamp < FO + 2) vm.warp(FO + 2);
        _recordOpenAs(keeper, ISettlementOracle.Tier.A, FO, NVDA_PRICE, CONF);
    }

    /// @dev A final tier-A close at `s`, then every FRI market settled. An UPDOWN market without an open is voided.
    function _closeAndSettleFri(int64 s) internal {
        uint80 rid = _round(10, s, FC - 60);
        if (block.timestamp < FC + 5) vm.warp(FC + 5);
        _submit(ISettlementOracle.Tier.A, FC, s, CONF, rid);
        so.settleMarkets(address(nvda), FRI, 0, type(uint256).max);
    }

    /// @dev What a final market's sweep returns to the pool: cash above the final reserve
    ///      (MarketSettlement.sweepFinal).
    function _returnedOf(address market) internal view returns (uint256) {
        uint256 c = LMSRMarket(market).cash();
        uint256 r = LMSRMarket(market).liability();
        return c > r ? c - r : 0;
    }
}
