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
    uint256 internal constant DEPOSITOR_PK = 0x5EED;
    address internal depositor = vm.addr(DEPOSITOR_PK);
    address internal lp1 = makeAddr("lp1");
    address internal lp2 = makeAddr("lp2");
    address internal lp3 = makeAddr("lp3");

    uint256 internal gDeposited;
    uint256 internal gWithdrawn;
    int256 internal gPnl;
    uint256 internal gFees;
    uint256 internal gBooked;
    StubPoolMarket[] internal stubs;
    /// @dev Every address that can be owed a withdrawal: the ghost owed sum is taken over these, not over `owedTotal`.
    address[] internal actors;
    mapping(address => bool) internal isActor;

    function setUp() public virtual {
        vm.warp(T0);
        usdg = new MockUSDG();
        hp = new HousePool(address(usdg), router, factory, timelock, depositor);
        _track(lp1);
        _track(lp2);
        _track(lp3);
    }

    function _track(address who) internal {
        if (isActor[who]) return;
        isActor[who] = true;
        actors.push(who);
    }

    /// @dev The depositor pays (M9 H3) and `who` receives the shares.
    function _deposit(address who, uint256 assets) internal returns (uint256 shares) {
        _track(who);
        usdg.mint(depositor, assets);
        vm.prank(depositor);
        usdg.approve(address(hp), assets);
        vm.prank(depositor);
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
        _track(who);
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
            int256(gDeposited) - int256(gWithdrawn) + gPnl + int256(gFees) + int256(gBooked),
            "I6: freeCash + reserved = deposited - withdrawn + realised P&L + fees + booked transfers"
        );
        // Independent expectations: a live stub holds exactly its budget in USDG (nothing else reaches it before the
        // sweep), and its worst/best are that budget plus the marks the stub itself was told to report.
        int256 gSumWorst;
        int256 gSumBest;
        uint256 gReserved;
        uint256 gTraded;
        for (uint256 i; i < stubs.length; ++i) {
            StubPoolMarket s = stubs[i];
            (uint128 w, uint128 b, uint128 budget, bool live, bool tr) = hp.marketInfo(address(s));
            uint256 funded = usdg.balanceOf(address(s));
            bool gLive = funded != 0 && !s.ghostSwept();
            assertEq(live, gLive, "ghost: live");
            if (!gLive) continue;
            assertEq(budget, funded, "ghost: budget");
            assertEq(tr, s.ghostTraded(), "ghost: traded");
            assertEq(int256(uint256(w)), int256(funded) + s.ghostWorst(), "ghost: market worst");
            assertEq(int256(uint256(b)), int256(funded) + s.ghostBest(), "ghost: market best");
            gSumWorst += int256(funded) + s.ghostWorst();
            gSumBest += int256(funded) + s.ghostBest();
            gReserved += funded;
            if (s.ghostTraded()) ++gTraded;
        }
        assertEq(int256(hp.sumWorst()), gSumWorst, "I13: sumWorst");
        assertEq(int256(hp.sumBest()), gSumBest, "I13: sumBest");
        assertEq(hp.tradedLiveMarkets(), gTraded, "I13: tradedLive");
        assertEq(hp.reserved(), gReserved, "reserved = live budgets");
        uint256 gOwed;
        for (uint256 i; i < actors.length; ++i) {
            gOwed += hp.owedWithdrawal(actors[i]);
        }
        assertEq(hp.owedTotal(), gOwed, "owedTotal = sum of owed amounts");
        assertGe(usdg.balanceOf(address(hp)), hp.freeCash() + gOwed, "solvency");
        assertGe(hp.balanceOf(address(hp)), hp.queuedShares(), "the pool holds every queued share");
    }
}
