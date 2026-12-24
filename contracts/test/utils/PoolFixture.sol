// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {ClsrStaking} from "../../src/ClsrStaking.sol";
import {ClsrToken} from "../../src/ClsrToken.sol";
import {FeeRouter} from "../../src/FeeRouter.sol";
import {HousePool} from "../../src/HousePool.sol";
import {LMSRMarket} from "../../src/LMSRMarket.sol";
import {SettlementFixture} from "./SettlementFixture.sol";

/// @notice The M3 stack (real factory, markets and oracle) with the real HousePool, FeeRouter, ClsrToken and
///         ClsrStaking (M7 spec §8). Deploy order: token, staking, then the Fixture's calendar, allow-list, pool,
///         router, oracle, factory. The pool is seeded so every default listing fits the caps.
abstract contract PoolFixture is SettlementFixture {
    /// @dev The opening deposit. 2,000 USDG budgets at 0.75% need 266,667. A small-pool suite sets both, and `MAX_BUDGET_BPS`.
    uint256 internal SEED = 300_000e6;
    uint16 internal MAX_BUDGET_BPS = 75; // the pool's own default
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
        if (MAX_BUDGET_BPS == 75) return;
        vm.prank(timelock);
        hp.setLimits(MAX_BUDGET_BPS, 4_000, 25);
    }

    /// @dev A reserve cap with room for `halves` / 2 budgets of the seeded pool.
    function _reserveBps(uint256 halves) internal view returns (uint16) {
        return uint16(halves * BUDGET * 10_000 / (2 * SEED));
    }

    /// @dev The one depositor (the seeder, M9 H3) pays; `who` receives the shares.
    function _lpDeposit(address who, uint256 amount) internal returns (uint256 shares) {
        usdg.mint(seeder, amount);
        vm.startPrank(seeder);
        usdg.approve(address(hp), amount);
        shares = hp.deposit(amount, who, 0);
        vm.stopPrank();
    }

    /// @dev Exactly two contracts. The pool takes the router at the next nonce; the router takes the oracle that
    ///      `_deployOracle` creates next. Both take the predicted factory.
    function _deployPoolAndRouter(address predictedFactory, address predictedOracle)
        internal
        override
        returns (address, address)
    {
        address predictedRouter = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        hp = new HousePool(address(usdg), predictedRouter, predictedFactory, timelock, seeder);
        fr = new FeeRouter(address(usdg), address(hp), predictedFactory, predictedOracle, timelock, treasury);
        require(address(fr) == predictedRouter, "router address prediction");
        return (address(hp), address(fr));
    }

    function _poolFundsMarkets() internal pure override returns (bool) {
        return true;
    }

    /// @dev A final close at `s` (a round one minute before the bell), then every FRI market settled.
    function _closeAndSettleFri(int64 s) internal {
        _closeAt(s);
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
