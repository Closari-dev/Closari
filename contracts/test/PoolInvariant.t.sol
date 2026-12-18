// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {FeeRouter} from "../src/FeeRouter.sol";
import {HousePool} from "../src/HousePool.sol";
import {LMSRMarket} from "../src/LMSRMarket.sol";
import {MarketFactory} from "../src/MarketFactory.sol";
import {SettlementOracle} from "../src/SettlementOracle.sol";
import {ILMSRMarket} from "../src/interfaces/ILMSRMarket.sol";
import {ISettlementOracle} from "../src/interfaces/ISettlementOracle.sol";
import {MockUSDG} from "./mocks/MockUSDG.sol";
import {isExpectedTradeRevert} from "./utils/ExpectedReverts.sol";
import {PoolFixture} from "./utils/PoolFixture.sol";
import {PythStructs} from "@pythnetwork/pyth-sdk-solidity/PythStructs.sol";
import {Test} from "forge-std/Test.sol";

/// @notice LPs deposit, exit and queue; traders trade several FRI markets; the day settles (or expires), markets are
///         swept, fees distributed and claimed; MON may be listed. Ghosts follow I6 from outside the pool's ledger.
contract PoolHandler is Test {
    struct Wiring {
        HousePool hp;
        FeeRouter fr;
        MarketFactory factory;
        SettlementOracle so;
        MockUSDG usdg;
        address nvda;
        bytes32 pythId;
        uint32 fri;
        uint32 mon;
        uint64 fc;
        uint80 rid;
        uint256 seed;
    }

    int64 internal constant PRICE = 18_812_000_000;
    uint64 internal constant CONF = 9_000_000;

    HousePool internal hp;
    FeeRouter internal fr;
    MarketFactory internal factory;
    SettlementOracle internal so;
    MockUSDG internal usdg;
    address internal nvda;
    bytes32 internal pythId;
    uint32 internal fri;
    uint32 internal mon;
    uint64 internal fc;
    uint80 internal rid;

    address[6] internal actors;
    address[2] internal builders;
    address[] internal friday;
    address[] public allMarkets;
    mapping(address => bool) public isSwept;

    uint256 public deposited;
    uint256 public withdrawn;
    int256 public pnl;
    uint256 public poolFees;
    bool public unexpected;
    bool public settled;
    bool public monListed;
    uint256 public tradableAttempts;
    uint256 public trades;
    uint256 public depositAttempts;
    uint256 public deposits;
    uint256 public sweeps;
    uint256 public distributions;
    uint256 public processed;

    constructor(Wiring memory w) {
        hp = w.hp;
        fr = w.fr;
        factory = w.factory;
        so = w.so;
        usdg = w.usdg;
        nvda = w.nvda;
        pythId = w.pythId;
        fri = w.fri;
        mon = w.mon;
        fc = w.fc;
        rid = w.rid;
        deposited = w.seed;
        friday = factory.marketsOf(nvda, fri);
        for (uint256 i; i < friday.length; ++i) {
            if (friday[i] != address(0)) allMarkets.push(friday[i]);
        }
        builders[0] = address(0xB01);
        builders[1] = address(0xB02);
        for (uint256 i; i < 6; ++i) {
            actors[i] = address(uint160(0x3000 + i));
            usdg.mint(actors[i], 10_000_000e6);
            vm.startPrank(actors[i]);
            usdg.approve(address(hp), type(uint256).max);
            for (uint256 j; j < friday.length; ++j) {
                if (friday[j] != address(0)) usdg.approve(friday[j], type(uint256).max);
            }
            vm.stopPrank();
        }
        usdg.mint(address(this), 1_000_000e6);
        usdg.approve(address(fr), type(uint256).max);
        vm.deal(address(this), 10 ether);
    }

    function allMarketsLength() external view returns (uint256) {
        return allMarkets.length;
    }

    // ------------------------------------------------------------ LP actions

    function deposit(uint256 a, uint256 amt) external {
        address who = actors[a % 6];
        amt = bound(amt, 1e6, 50_000e6);
        bool frozen = hp.tradedLiveMarkets() != 0 && block.timestamp >= hp.freezeFrom();
        if (!frozen) ++depositAttempts;
        vm.prank(who);
        try hp.deposit(amt, who, 0) {
            deposited += amt;
            ++deposits;
        } catch (bytes memory e) {
            if (!frozen) unexpected = true; // an open, funded deposit of ≥ 1 USDG always mints shares
            _note(e);
        }
    }

    function withdrawInstant(uint256 a, uint256 sh) external {
        address who = actors[a % 6];
        uint256 bal = hp.balanceOf(who);
        if (bal == 0) return;
        sh = bound(sh, 1, bal);
        uint256 before = usdg.balanceOf(who) + hp.owedWithdrawal(who);
        vm.prank(who);
        try hp.withdrawInstant(sh, who, 0) returns (uint256 out) {
            uint256 got = usdg.balanceOf(who) + hp.owedWithdrawal(who) - before;
            if (got != out) unexpected = true;
            withdrawn += got;
        } catch (bytes memory e) {
            _note(e);
        }
    }

    function requestWithdraw(uint256 a, uint256 sh) external {
        address who = actors[a % 6];
        uint256 bal = hp.balanceOf(who);
        if (bal == 0) return;
        sh = bound(sh, 1, bal);
        vm.prank(who);
        try hp.requestWithdraw(sh, who) {}
        catch (bytes memory e) {
            _note(e);
        }
    }

    function processQueue(uint256 n) external {
        n = bound(n, 1, 5);
        uint256 before = _lpHoldings();
        try hp.processQueue(n) {
            withdrawn += _lpHoldings() - before;
            ++processed;
        } catch (bytes memory e) {
            _note(e);
        }
    }

    function claimWithdrawal(uint256 a) external {
        address who = actors[a % 6];
        vm.prank(who);
        try hp.claimWithdrawal() {}
        catch (bytes memory e) {
            _note(e);
        }
    }

    // ------------------------------------------------------------ trading (ABOVE 0..5 and RANGE 6)

    function buy(uint256 a, uint256 i, uint8 k, uint256 sh, uint256 b) external {
        address mAddr = friday[i % 7];
        if (mAddr == address(0)) return;
        LMSRMarket m = LMSRMarket(mAddr);
        ILMSRMarket.Config memory c = m.config();
        k = uint8(bound(k, 0, c.n - 1));
        sh = bound(sh, 1e6, 200e6);
        address who = actors[a % 6];
        address builder = b % 3 == 2 ? address(0) : builders[b % 2];
        if (m.state() == ILMSRMarket.State.Trading && block.timestamp < c.haltTs) ++tradableAttempts;
        vm.prank(who);
        try m.buy(k, sh, type(uint256).max, type(uint64).max, builder) {
            ++trades;
        } catch (bytes memory e) {
            if (!isExpectedTradeRevert(e)) unexpected = true;
        }
    }

    function sell(uint256 a, uint256 i, uint8 k, uint256 sh) external {
        address mAddr = friday[i % 7];
        if (mAddr == address(0)) return;
        LMSRMarket m = LMSRMarket(mAddr);
        k = uint8(bound(k, 0, m.config().n - 1));
        address who;
        uint256 held;
        for (uint256 j; j < 6 && held == 0; ++j) {
            who = actors[(a % 6 + j) % 6];
            held = m.shares(who, k);
        }
        if (held == 0) return;
        sh = bound(sh, 1, held);
        vm.prank(who);
        try m.sell(k, sh, 0, type(uint64).max, address(0)) {
            ++trades;
        } catch (bytes memory e) {
            if (!isExpectedTradeRevert(e)) unexpected = true;
        }
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 0, 1 hours));
    }

    // ------------------------------------------------------------ settlement, sweeps, fees

    function settle(uint256 r) external {
        if (settled) return;
        if (block.timestamp < fc + 5) {
            if (trades < 10 || r % 16 != 0) return; // keep the trading phase deep
            vm.warp(fc + 5);
        }
        if (block.timestamp <= fc + 7_200) {
            try so.submitClose{value: 1}(nvda, fri, ISettlementOracle.Tier.A, _upd(fc, fc - 61), rid) {}
            catch (bytes memory e) {
                _note(e);
            }
        } else {
            try so.voidExpired(nvda, fri) {}
            catch (bytes memory e) {
                _note(e);
            }
        }
        try so.settleMarkets(nvda, fri, 0, type(uint256).max) {
            settled = true;
        } catch (bytes memory e) {
            _note(e);
        }
    }

    function sweep(uint256 i) external {
        address mAddr = allMarkets[i % allMarkets.length];
        if (isSwept[mAddr]) return;
        LMSRMarket m = LMSRMarket(mAddr);
        if (m.state() == ILMSRMarket.State.Trading) return;
        uint256 c = m.cash();
        uint256 res = m.liability();
        uint256 ret = c > res ? c - res : 0;
        uint256 budget = m.config().budget;
        try m.sweep() {
            isSwept[mAddr] = true;
            pnl += int256(ret) - int256(budget);
            ++sweeps;
        } catch (bytes memory e) {
            _note(e);
        }
    }

    function distribute(uint256 i) external {
        address mAddr = allMarkets[i % allMarkets.length];
        LMSRMarket m = LMSRMarket(mAddr);
        bool resolved = m.state() == ILMSRMarket.State.Resolved;
        uint256 amount = m.feeEscrow();
        uint256 pot = m.builderFeesTotal() * 500 / 10_000;
        try fr.distribute(mAddr) {
            if (resolved && amount != 0) {
                poolFees += amount - amount * 1_000 / 10_000 - amount * 500 / 10_000 - pot;
                ++distributions;
            }
        } catch (bytes memory e) {
            _note(e);
        }
    }

    function claim(uint256 i, uint256 a) external {
        LMSRMarket m = LMSRMarket(allMarkets[i % allMarkets.length]);
        try m.claim(actors[a % 6]) {}
        catch (bytes memory e) {
            _note(e);
        }
    }

    function claimBuilder(uint256 b) external {
        try fr.claimBuilder(builders[b % 2], allMarkets) {}
        catch (bytes memory e) {
            _note(e);
        }
    }

    function claimTreasury() external {
        try fr.claimTreasury() {}
        catch (bytes memory e) {
            _note(e);
        }
    }

    function claimBounty() external {
        try fr.claimBounty(address(this)) {}
        catch (bytes memory e) {
            _note(e);
        }
    }

    function fundBounty(uint256 amt) external {
        amt = bound(amt, 1, 10e6);
        try fr.fundBounty(amt) {}
        catch (bytes memory e) {
            _note(e);
        }
    }

    function listMonday() external {
        if (monListed) return;
        try factory.listDay(nvda, mon, new bytes[](0)) returns (address[] memory m2) {
            monListed = true;
            for (uint256 i; i < m2.length; ++i) {
                if (m2[i] != address(0)) allMarkets.push(m2[i]);
            }
        } catch (bytes memory e) {
            _note(e); // TooEarly, PreviousDayNotFinal, QueuePending, ReferenceUpdateRequired, NoMarketsOpened
        }
    }

    // ------------------------------------------------------------ internals

    function _lpHoldings() internal view returns (uint256 s) {
        for (uint256 i; i < 6; ++i) {
            s += usdg.balanceOf(actors[i]) + hp.owedWithdrawal(actors[i]);
        }
    }

    function _upd(uint64 pt, uint64 prev) internal view returns (bytes[] memory u) {
        PythStructs.PriceFeed memory f;
        f.id = pythId;
        f.price = PythStructs.Price({price: PRICE, conf: CONF, expo: -8, publishTime: pt});
        f.emaPrice = f.price;
        u = new bytes[](1);
        u[0] = abi.encode(f, prev);
    }

    /// @dev Named custom errors are expected refusals; a panic or empty revert data is not.
    function _note(bytes memory e) internal {
        if (e.length < 4) {
            unexpected = true;
            return;
        }
        bytes4 sel;
        assembly {
            sel := mload(add(e, 32))
        }
        if (sel == 0x4e487b71) unexpected = true; // Panic(uint256)
    }
}

contract PoolInvariantTest is PoolFixture {
    PoolHandler internal h;

    function setUp() public override {
        super.setUp();
        uint80 rid = _round(10, NVDA_PRICE, FC - 60); // the Chainlink round the handler's close cites
        _listFri();
        h = new PoolHandler(
            PoolHandler.Wiring({
                hp: hp,
                fr: fr,
                factory: factory,
                so: so,
                usdg: usdg,
                nvda: address(nvda),
                pythId: PYTH_ID,
                fri: FRI,
                mon: MON,
                fc: FC,
                rid: rid,
                seed: SEED
            })
        );
        targetContract(address(h));
    }

    /// forge-config: default.invariant.runs = 32
    /// forge-config: default.invariant.depth = 100
    function invariant_poolLedgerMarksAndSolvency() public view {
        assertEq(
            int256(hp.freeCash() + hp.reserved()),
            int256(h.deposited()) - int256(h.withdrawn()) + h.pnl() + int256(h.poolFees()),
            "I6"
        );
        uint256 n = h.allMarketsLength();
        uint256 sw;
        uint256 sb;
        uint256 res;
        uint256 traded;
        for (uint256 i; i < n; ++i) {
            address m = h.allMarkets(i);
            LMSRMarket mk = LMSRMarket(m);
            assertGe(mk.cash(), mk.liability(), "I5: a market never returns less than nothing");
            assertLe(fr.builderPaid(m), fr.builderPot(m), "I10: builder claims within the pot");
            (uint128 w, uint128 b, uint128 budget, bool live, bool tr) = hp.marketInfo(m);
            if (!live) continue;
            sw += w;
            sb += b;
            res += budget;
            if (tr) ++traded;
            assertLe(uint256(w), uint256(b), "worst <= best");
            if (mk.state() == ILMSRMarket.State.Trading) {
                assertEq(uint256(w), mk.cash() - mk.liability(), "stored worst = cash - max t");
            }
        }
        assertEq(hp.sumWorst(), sw, "I13: sumWorst");
        assertEq(hp.sumBest(), sb, "I13: sumBest");
        assertEq(hp.reserved(), res, "reserved = live budgets");
        assertEq(hp.tradedLiveMarkets(), traded, "I13: tradedLive");
        assertGe(usdg.balanceOf(address(hp)), hp.freeCash() + hp.owedTotal(), "pool solvency");
        assertGe(
            usdg.balanceOf(address(fr)), fr.treasuryOwed() + fr.bountyFund() + fr.builderReserve(), "router solvency"
        );
        assertLe(fr.bountyOwedTotal(), fr.bountyFund(), "bounties owed within the fund");
        assertFalse(h.unexpected(), "panic, empty revert or an unexplained refusal");
    }

    /// @dev Anti-vacuity, counted only over attempts made while the action was possible.
    function afterInvariant() public view {
        if (h.tradableAttempts() >= 10) assertGt(h.trades(), 0, "no trade succeeded although trades were possible");
        if (h.depositAttempts() >= 5) assertGt(h.deposits(), 0, "no deposit succeeded although deposits were open");
    }

    /// @dev Drives every path once so a regression shows here even if a campaign misses it.
    function test_handler_reachesEveryPath() public {
        h.deposit(0, 10_000e6);
        h.requestWithdraw(0, 1_000e6);
        for (uint256 i; i < 12; ++i) {
            h.buy(i, i, uint8(i), 5e6 + i * 1e6, i);
        }
        assertGe(h.trades(), 10);
        h.withdrawInstant(0, 500e6);
        h.settle(0); // r % 16 == 0 and ≥ 10 trades: warps to the close and settles
        assertTrue(h.settled());
        for (uint256 i; i < h.allMarketsLength(); ++i) {
            h.sweep(i);
            h.distribute(i);
            h.claim(i, i);
        }
        assertEq(h.sweeps(), 8);
        assertGt(h.distributions(), 0);
        h.claimBuilder(0);
        h.claimBuilder(1);
        h.claimTreasury();
        h.fundBounty(5e6);
        h.claimBounty();
        h.processQueue(5);
        assertEq(h.processed(), 1);
        h.listMonday();
        assertTrue(h.monListed());
        invariant_poolLedgerMarksAndSolvency();
        assertFalse(h.unexpected());
    }
}
