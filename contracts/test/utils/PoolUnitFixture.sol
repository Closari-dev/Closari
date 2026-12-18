// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {HousePool} from "../../src/HousePool.sol";
import {IHousePool} from "../../src/interfaces/IHousePool.sol";
import {MockUSDG} from "../mocks/MockUSDG.sol";
import {StubPoolMarket} from "../mocks/StubPoolMarket.sol";
import {Test, Vm} from "forge-std/Test.sol";

/// @notice HousePool alone: the test plays the factory and the router through pranks; StubPoolMarket plays the
///         markets. Every helper keeps a ghost ledger and checks I6, I13 and solvency after the operation (spec §9).
abstract contract PoolUnitFixture is Test {
    uint64 internal constant T0 = 1_795_000_000;

    MockUSDG internal usdg;
    HousePool internal hp;
    address internal factory = makeAddr("factory");
    address internal router = makeAddr("router");
    address internal timelock = makeAddr("timelock");
    address internal lp1 = makeAddr("lp1");
    address internal lp2 = makeAddr("lp2");
    address internal lp3 = makeAddr("lp3");

    uint256 internal gDeposited;
    uint256 internal gWithdrawn;
    int256 internal gPnl;
    uint256 internal gFees;
    StubPoolMarket[] internal stubs;

    function setUp() public virtual {
        vm.warp(T0);
        usdg = new MockUSDG();
        hp = new HousePool(address(usdg), router, factory, timelock);
    }

    function _deposit(address who, uint256 assets) internal returns (uint256 shares) {
        usdg.mint(who, assets);
        vm.prank(who);
        usdg.approve(address(hp), assets);
        vm.prank(who);
        shares = hp.deposit(assets, who, 0);
        gDeposited += assets;
        _checkLedger();
    }

    /// @dev Withdrawn = what reached the receiver or became owed to it, checked against the returned amount.
    function _withdraw(address who, uint256 shares) internal returns (uint256 out) {
        uint256 before = usdg.balanceOf(who) + hp.owedWithdrawal(who);
        vm.prank(who);
        out = hp.withdrawInstant(shares, who, 0);
        assertEq(usdg.balanceOf(who) + hp.owedWithdrawal(who) - before, out, "paid or owed");
        gWithdrawn += out;
        _checkLedger();
    }

    function _stub(uint64 haltTs) internal returns (StubPoolMarket m) {
        m = new StubPoolMarket(hp, usdg, haltTs);
        stubs.push(m);
    }

    function _allocate(StubPoolMarket m, uint256 budget) internal {
        vm.prank(factory);
        hp.allocate(address(m), budget);
        _checkLedger();
    }

    function _mark(StubPoolMarket m, int256 dWorst, int256 dBest) internal {
        m.mark(dWorst, dBest);
        _checkLedger();
    }

    /// @dev Traders' losses sit in the market: mint any shortfall into the stub before it returns `returned`.
    function _sweep(StubPoolMarket m, uint256 returned) internal {
        (,, uint128 budget,,) = hp.marketInfo(address(m));
        uint256 bal = usdg.balanceOf(address(m));
        if (returned > bal) usdg.mint(address(m), returned - bal);
        m.sweep(budget, returned);
        gPnl += int256(returned) - int256(uint256(budget));
        _checkLedger();
    }

    function _addFees(uint256 amount) internal {
        usdg.mint(router, amount);
        vm.prank(router);
        usdg.transfer(address(hp), amount);
        vm.prank(router);
        hp.addFees(amount);
        gFees += amount;
        _checkLedger();
    }

    function _request(address who, uint256 shares) internal returns (uint256 id) {
        vm.prank(who);
        id = hp.requestWithdraw(shares, who);
        _checkLedger();
    }

    /// @dev Withdrawn = the WithdrawProcessed amounts (paid or deferred), read from the logs, not from freeCash.
    function _process(uint256 maxItems) internal returns (uint256 paid) {
        vm.recordLogs();
        hp.processQueue(maxItems);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(hp) && logs[i].topics[0] == IHousePool.WithdrawProcessed.selector) {
                paid += abi.decode(logs[i].data, (uint256));
            }
        }
        gWithdrawn += paid;
        _checkLedger();
    }

    function _pps() internal view returns (uint256) {
        return hp.navInstant() * 1e18 / hp.totalSupply();
    }

    function _checkLedger() internal view {
        assertEq(
            int256(hp.freeCash() + hp.reserved()),
            int256(gDeposited) - int256(gWithdrawn) + gPnl + int256(gFees),
            "I6: freeCash + reserved = deposited - withdrawn + realised P&L + fees"
        );
        uint256 sw;
        uint256 sb;
        uint256 res;
        uint256 traded;
        for (uint256 i; i < stubs.length; ++i) {
            (uint128 w, uint128 b, uint128 budget, bool live, bool tr) = hp.marketInfo(address(stubs[i]));
            if (!live) continue;
            sw += w;
            sb += b;
            res += budget;
            if (tr) ++traded;
        }
        assertEq(hp.sumWorst(), sw, "I13: sumWorst");
        assertEq(hp.sumBest(), sb, "I13: sumBest");
        assertEq(hp.tradedLiveMarkets(), traded, "I13: tradedLive");
        assertEq(hp.reserved(), res, "reserved = live budgets");
        assertGe(usdg.balanceOf(address(hp)), hp.freeCash() + hp.owedTotal(), "solvency");
    }
}
