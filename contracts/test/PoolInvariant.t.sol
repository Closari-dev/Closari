// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {FeeRouter} from "../src/FeeRouter.sol";
import {HousePool} from "../src/HousePool.sol";
import {LMSRMarket} from "../src/LMSRMarket.sol";
import {MarketFactory} from "../src/MarketFactory.sol";
import {SettlementOracle} from "../src/SettlementOracle.sol";
import {IHousePool} from "../src/interfaces/IHousePool.sol";
import {ILMSRMarket} from "../src/interfaces/ILMSRMarket.sol";
import {MockUSDG} from "./mocks/MockUSDG.sol";
import {isExpectedTradeRevert} from "./utils/ExpectedReverts.sol";
import {PoolFixture} from "./utils/PoolFixture.sol";
import {Test} from "forge-std/Test.sol";

/// @notice LPs deposit, exit and queue; traders trade several FRI markets; the day settles (or expires), markets are
///         swept, fees distributed and claimed; MON may be listed. The handler keeps its own books (which markets
///         traded, which are swept, per-outcome shares, the freeze point, the window) and uses them as the oracle for
///         every refusal, so the pool's views are never used to judge the pool.
contract PoolHandler is Test {
    struct Wiring {
        HousePool hp;
        FeeRouter fr;
        MarketFactory factory;
        SettlementOracle so;
        MockUSDG usdg;
        address nvda;
        uint32 fri;
        uint32 mon;
        uint64 fc;
        uint80 rid;
        uint256 seed;
        address seeder;
        uint256 minOrder; // shares, base units
        uint256 maxOrder;
        uint256 maxDeposit;
        address timelock;
        address guardian;
        uint256 cap;
    }

    uint256 internal constant N = 7; // LP and trading accounts; the last one is the seeder (a large LP)
    uint64 internal constant FREEZE = 1_800;

    HousePool internal hp;
    FeeRouter internal fr;
    MarketFactory internal factory;
    SettlementOracle internal so;
    MockUSDG internal usdg;
    address internal nvda;
    uint32 internal fri;
    uint32 internal mon;
    uint64 internal fc;
    uint80 internal rid;
    address internal timelock;
    address internal guardian;
    uint256 internal openCap; // what the owner opens deposits to
    uint256 internal cap; // the handler's own copy of the cap in force
    uint256 public othersDeposits;
    uint256 public othersRefused;
    uint256 public tooSmall;
    uint256 public stampedes;
    uint256 internal minOrder;
    uint256 internal maxOrder;
    uint256 internal maxDeposit;

    address[7] internal actors;
    address[2] internal builders;
    address[] internal friday;
    address[] public allMarkets;
    mapping(address => bool) public isSwept;
    mapping(address => bool) public hasTraded; // the handler's own record: a trade moved the market's marks
    mapping(address => uint256) public nOf;
    mapping(address => uint64) public haltOf;
    mapping(address => uint256) public budgetOf;
    mapping(address => mapping(uint256 => uint256)) internal tk; // Σ over actors of shares, per outcome
    uint64 internal myWindow; // the handler's own copy of the queue window start

    uint256 public deposited;
    uint256 public withdrawn;
    int256 public pnl;
    uint256 public poolFees;
    bool public unexpected;
    string public failure;
    bool public settled;
    bool public monListed;
    uint256 public calls;
    // counters, each paired with the number of attempts made while the state was possible
    uint256 public tradableAttempts;
    uint256 public trades;
    uint256 public depositAttempts;
    uint256 public deposits;
    uint256 public frozenAttempts;
    uint256 public frozenRefusals;
    uint256 public capExpected;
    uint256 public cappedExits;
    uint256 public instantExits;
    uint256 public sweepAttempts;
    uint256 public sweeps;
    uint256 public feesFirstAttempts; // sweeps of a resolved market whose fees are still in its escrow
    uint256 public feesFirstRefusals;
    uint256 public distAttempts;
    uint256 public distributions;
    uint256 public payExpected;
    uint256 public queuePaid;
    uint256 public windowsOpened;
    uint256 public keeperDays;
    uint256 public gifts; // plain transfers not booked yet
    uint256 public booked;
    uint256 public bookings;

    modifier tick() {
        ++calls;
        _;
    }

    constructor(Wiring memory w) {
        hp = w.hp;
        fr = w.fr;
        factory = w.factory;
        so = w.so;
        usdg = w.usdg;
        nvda = w.nvda;
        fri = w.fri;
        mon = w.mon;
        fc = w.fc;
        rid = w.rid;
        deposited = w.seed;
        (minOrder, maxOrder, maxDeposit) = (w.minOrder, w.maxOrder, w.maxDeposit);
        (timelock, guardian, openCap) = (w.timelock, w.guardian, w.cap);
        _open(w.cap);
        myWindow = hp.windowOpenedAt();
        friday = factory.marketsOf(nvda, fri);
        for (uint256 i; i < friday.length; ++i) {
            if (friday[i] != address(0)) _register(friday[i]);
        }
        builders[0] = address(0xB01);
        builders[1] = address(0xB02);
        for (uint256 i; i < N; ++i) {
            actors[i] = i == N - 1 ? w.seeder : address(uint160(0x3000 + i));
            usdg.mint(actors[i], 1_000_000_000e6);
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

    function _register(address m) internal {
        ILMSRMarket.Config memory c = LMSRMarket(m).config();
        allMarkets.push(m);
        nOf[m] = c.n;
        haltOf[m] = c.haltTs;
        budgetOf[m] = c.budget;
    }

    function allMarketsLength() external view returns (uint256) {
        return allMarkets.length;
    }

    function actorAt(uint256 i) external view returns (address) {
        return actors[i];
    }

    function actorCount() external pure returns (uint256) {
        return N;
    }

    /// @dev The handler's own set of traded, unswept markets, and the earliest freeze point among them.
    function tradedSet() public view returns (uint256 cnt, uint64 from) {
        from = type(uint64).max;
        for (uint256 i; i < allMarkets.length; ++i) {
            address m = allMarkets[i];
            if (!hasTraded[m] || isSwept[m]) continue;
            ++cnt;
            uint64 f = haltOf[m] - FREEZE;
            if (f < from) from = f;
        }
    }

    /// @dev min and max over outcomes of the shares outstanding, from the handler's own ledger.
    function ledgerExtremes(address m) public view returns (uint256 lo, uint256 hi) {
        lo = type(uint256).max;
        for (uint256 k; k < nOf[m]; ++k) {
            uint256 t = tk[m][k];
            if (t < lo) lo = t;
            if (t > hi) hi = t;
        }
    }

    /// @dev The same, read from the market: Σ over actors of shares(actor, k).
    function shareExtremes(address m) public view returns (uint256 lo, uint256 hi) {
        lo = type(uint256).max;
        for (uint256 k; k < nOf[m]; ++k) {
            uint256 t;
            for (uint256 a; a < N; ++a) {
                t += LMSRMarket(m).shares(actors[a], uint8(k));
            }
            if (t < lo) lo = t;
            if (t > hi) hi = t;
        }
    }

    // ------------------------------------------------------------ LP actions

    function _open(uint256 c) internal {
        vm.prank(timelock);
        hp.setDepositCap(c);
        cap = c;
    }

    /// @dev The owner opens or moves the cap; one call in four is the guardian closing deposits.
    function moveCap(uint256 r) external tick {
        if (r % 4 == 0) {
            vm.prank(guardian);
            hp.closeDeposits();
            cap = 0;
        } else {
            _open(r % 4 == 1 ? bound(r >> 2, 1, 2 * openCap) : openCap);
        }
    }

    /// @dev Everybody pays for their own shares: the last actor is the pool's depositor and has no limit, the others
    ///      have the cap.
    function deposit(uint256 a, uint256 amt) external tick {
        _depositAs(a % N, bound(amt, 1, maxDeposit));
    }

    /// @dev Fills the cap to the unit, or goes one unit over it.
    function fillCap(uint256 a, bool over) external tick {
        uint256 nav = hp.navDeposit();
        if (cap <= nav) return;
        _depositAs(a % (N - 1), cap - nav + (over ? 1 : 0));
    }

    function _depositAs(uint256 i, uint256 amt) internal {
        address who = actors[i];
        bool other = i != N - 1;
        (uint256 cnt, uint64 from) = tradedSet();
        uint256 nav = hp.navDeposit();
        bytes4 want;
        if (other && (cap == 0 || hp.totalSupply() <= 1_000)) want = HousePool.NotDepositor.selector;
        else if (other && nav + amt > cap) want = HousePool.DepositCapReached.selector;
        else if (cnt != 0 && block.timestamp >= from) want = IHousePool.DepositsFrozen.selector;
        else if (nav == 0) want = IHousePool.PoolInsolvent.selector;
        else if (amt * hp.totalSupply() / nav == 0) want = IHousePool.Slippage.selector; // would mint nothing
        bool frozen = want == IHousePool.DepositsFrozen.selector;
        if (frozen) ++frozenAttempts;
        else if (want == bytes4(0)) ++depositAttempts;
        vm.prank(who);
        try hp.deposit(amt, who, 0) {
            if (want != bytes4(0)) _fail("deposit succeeded when it had to be refused");
            if (other && hp.navDeposit() > cap) _fail("a deposit of another went over the cap");
            deposited += amt;
            ++deposits;
            if (other) ++othersDeposits;
        } catch (bytes memory e) {
            if (want == bytes4(0) || _sel(e) != want) _fail("deposit refused for an unexplained reason");
            else if (frozen) ++frozenRefusals;
            else if (other) ++othersRefused;
        }
    }

    /// @dev Every actor but one asks for everything, at once or by the queue: a run on the pool.
    function stampede(uint256 r) external tick {
        if (r % 4 != 0) return;
        ++stampedes;
        uint256 stays = (r >> 3) % N;
        for (uint256 i; i < N; ++i) {
            uint256 bal = hp.balanceOf(actors[i]);
            if (i == stays || bal == 0) continue;
            if ((r >> (8 + i)) % 2 == 0) _exit(actors[i], bal);
            else _ask(actors[i], bal);
        }
    }

    /// @dev Anyone may send USDG to the pool; only the depositor books it, for all shares alike.
    function gift(uint256 a, uint256 amt) external tick {
        amt = bound(amt, 1, maxDeposit / 10);
        vm.prank(actors[a % N]);
        usdg.transfer(address(hp), amt);
        gifts += amt;
    }

    function book(uint256 a) external tick {
        address who = actors[a % 2 == 0 ? N - 1 : a % N];
        uint256 supply = hp.totalSupply();
        bytes4 want = who != actors[N - 1]
            ? HousePool.NotDepositor.selector
            : supply < 1e6 ? HousePool.TooFewShares.selector : gifts == 0 ? IHousePool.ZeroAmount.selector : bytes4(0);
        vm.prank(who);
        try hp.bookTransfer() returns (uint256 amount) {
            if (want != bytes4(0) || amount != gifts || hp.totalSupply() != supply) _fail("booked wrongly");
            booked += amount;
            gifts = 0;
            ++bookings;
        } catch (bytes memory e) {
            if (want == bytes4(0) || _sel(e) != want) _fail("bookTransfer refused for an unexplained reason");
        }
    }

    function withdrawInstant(uint256 a, uint256 sh) external tick {
        address who = actors[a % N];
        uint256 bal = hp.balanceOf(who);
        if (bal == 0) return;
        _exit(who, sh % 4 == 0 ? bal : bound(sh, 1, bal)); // a quarter of the exits are whole positions
    }

    /// @dev Anybody can leave whenever the free cash that is not queued covers it, closed or frozen or not.
    function _exit(address who, uint256 sh) internal {
        uint256 out = _instantOut(sh);
        uint256 q = hp.queuedAssetsEstimate();
        uint256 free = hp.freeCash();
        bool capped = out > (free > q ? free - q : 0);
        if (capped) ++capExpected;
        uint256 before = usdg.balanceOf(who) + hp.owedWithdrawal(who);
        (uint256 nav0, uint256 supply0) = (hp.navInstant(), hp.totalSupply());
        vm.prank(who);
        try hp.withdrawInstant(sh, who, 0) returns (uint256 got) {
            uint256 paid = usdg.balanceOf(who) + hp.owedWithdrawal(who) - before;
            if (capped || got != out || paid != out) _fail("instant exit differs from the oracle");
            if (hp.navInstant() * supply0 < nav0 * hp.totalSupply()) _fail("an exit took from the other holders");
            withdrawn += paid;
            ++instantExits;
        } catch (bytes memory e) {
            if (capped && _sel(e) == IHousePool.InsufficientFreeCash.selector) ++cappedExits;
            else _fail("instant exit refused for an unexplained reason");
        }
    }

    function _instantOut(uint256 sh) internal view returns (uint256) {
        uint256 gross = sh * hp.navInstant() / hp.totalSupply();
        (,, uint16 feeBps) = hp.limits();
        uint256 fee = (gross * feeBps + 9_999) / 10_000; // rounds up
        return gross - fee;
    }

    function requestWithdraw(uint256 a, uint256 sh) external tick {
        address who = actors[a % N];
        uint256 bal = hp.balanceOf(who);
        if (bal == 0) return;
        _ask(who, sh % 4 == 0 ? bal : bound(sh, 1, bal));
    }

    function _ask(address who, uint256 sh) internal {
        bool small = sh * hp.navInstant() / hp.totalSupply() < 10e6;
        vm.prank(who);
        try hp.requestWithdraw(sh, who) {
            if (small) _fail("a request under 10 USDG was taken");
        } catch (bytes memory e) {
            if (!small || _sel(e) != HousePool.RequestTooSmall.selector) _fail("a funded request was refused");
            else ++tooSmall;
        }
    }

    function processQueue(uint256 n) external tick {
        _processQueue(bound(n, 1, 5));
    }

    function _processQueue(uint256 n) internal {
        (uint256 cnt,) = tradedSet();
        uint256 head0 = hp.queueHead();
        bool paysNow;
        if (cnt == 0 && head0 < hp.queueTail()) {
            (, uint64 at,, uint256 shares) = hp.requests(head0);
            bool matured = at < myWindow || block.timestamp >= uint256(at) + 24 hours;
            paysNow = matured && shares * hp.navInstant() / hp.totalSupply() <= hp.freeCash();
        }
        if (paysNow) ++payExpected;
        uint256 before = _lpHoldings();
        try hp.processQueue(n) {
            uint256 head1 = hp.queueHead();
            if (cnt != 0) _fail("the queue ran while a traded market was live");
            if (paysNow != (head1 > head0)) _fail("queue progress differs from the oracle");
            withdrawn += _lpHoldings() - before;
            queuePaid += head1 - head0;
        } catch (bytes memory e) {
            if (cnt == 0 || _sel(e) != IHousePool.MarketsTrading.selector) _fail("processQueue refused wrongly");
        }
    }

    // ------------------------------------------------------------ trading (ABOVE 0..5 and RANGE 6)

    // Three selectors for buys so trading dominates the campaign.
    function buy(uint256 a, uint256 i, uint8 k, uint256 sh, uint256 b) external tick {
        _buy(a, i, k, sh, b);
    }

    function buyMore(uint256 a, uint256 i, uint8 k, uint256 sh, uint256 b) external tick {
        _buy(a, i, k, sh, b);
    }

    function buyAgain(uint256 a, uint256 i, uint8 k, uint256 sh, uint256 b) external tick {
        _buy(a, i, k, sh, b);
    }

    function _buy(uint256 a, uint256 i, uint8 k, uint256 sh, uint256 b) internal {
        address mAddr = friday[i % 7];
        if (mAddr == address(0)) return;
        LMSRMarket m = LMSRMarket(mAddr);
        k = uint8(bound(k, 0, nOf[mAddr] - 1));
        sh = bound(sh, minOrder, maxOrder);
        address who = actors[a % N];
        address builder = b % 3 == 2 ? address(0) : builders[b % 2];
        if (m.state() == ILMSRMarket.State.Trading && block.timestamp < haltOf[mAddr]) ++tradableAttempts;
        (uint256 w0, uint256 b0) = _marks(mAddr);
        vm.prank(who);
        try m.buy(k, sh, type(uint256).max, type(uint64).max, builder) {
            ++trades;
            tk[mAddr][k] += sh;
            _afterTrade(mAddr, w0, b0);
        } catch (bytes memory e) {
            if (!isExpectedTradeRevert(e)) _fail("buy refused for an unexplained reason");
        }
    }

    function sell(uint256 a, uint256 i, uint8 k, uint256 sh) external tick {
        address mAddr = friday[i % 7];
        if (mAddr == address(0)) return;
        LMSRMarket m = LMSRMarket(mAddr);
        k = uint8(bound(k, 0, nOf[mAddr] - 1));
        address who;
        uint256 held;
        for (uint256 j; j < N && held == 0; ++j) {
            who = actors[(a % N + j) % N];
            held = m.shares(who, k);
        }
        if (held == 0) return;
        sh = bound(sh, 1, held);
        (uint256 w0, uint256 b0) = _marks(mAddr);
        vm.prank(who);
        try m.sell(k, sh, 0, type(uint64).max, address(0)) {
            ++trades;
            tk[mAddr][k] -= sh;
            _afterTrade(mAddr, w0, b0);
        } catch (bytes memory e) {
            if (!isExpectedTradeRevert(e)) _fail("sell refused for an unexplained reason");
        }
    }

    /// @dev worst and best marks the pool should hold: cash − max t and cash − min t.
    function _marks(address m) internal view returns (uint256 w, uint256 b) {
        (uint256 lo, uint256 hi) = ledgerExtremes(m);
        uint256 c = LMSRMarket(m).cash();
        return (c - hi, c - lo);
    }

    /// @dev The pool flags a market as traded when a trade moves either mark; so does the handler.
    function _afterTrade(address m, uint256 w0, uint256 b0) internal {
        (uint256 w1, uint256 b1) = _marks(m);
        if (!hasTraded[m] && (w1 != w0 || b1 != b0)) hasTraded[m] = true;
    }

    function warp(uint256 dt) external tick {
        // the day trades for three hours before its open: small steps until then, so the campaign trades
        uint256 target = block.timestamp + bound(dt, 0, block.timestamp < haltOf[friday[0]] ? 10 minutes : 2 hours);
        // most warps stop an hour after the close so the day usually settles; one in ten may run past the void deadline
        if (dt % 10 != 0 && target > fc + 3600) target = block.timestamp > fc + 3600 ? block.timestamp : fc + 3600;
        vm.warp(target);
    }

    // ------------------------------------------------------------ settlement, sweeps, fees

    function settle(uint256 r) external tick {
        if (settled) return;
        uint256 opens = fc + so.SETTLE_DELAY() + 1;
        if (block.timestamp < opens) {
            if (!((trades >= 8 && r % 3 == 0) || calls >= 50)) return; // keep the trading phase deep, but always settle
            vm.warp(opens);
        }
        if (block.timestamp <= fc + 7_200) {
            try so.settleClose(nvda, fri, rid) {}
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

    /// @dev Sweeps the next unswept market that is no longer trading, scanning from `i`.
    function sweep(uint256 i) external tick {
        uint256 len = allMarkets.length;
        for (uint256 j; j < len; ++j) {
            address m = allMarkets[(i % len + j) % len];
            if (isSwept[m] || LMSRMarket(m).state() == ILMSRMarket.State.Trading) continue;
            _sweep(m);
            return;
        }
    }

    /// @dev A resolved market whose fees are still in its escrow must be refused `FeesFirst`; any other final market
    ///      must sweep.
    function _sweep(address mAddr) internal {
        LMSRMarket m = LMSRMarket(mAddr);
        if (m.state() == ILMSRMarket.State.Resolved && m.feeEscrow() != 0) {
            ++feesFirstAttempts;
            try m.sweep() {
                _fail("a resolved market swept before its fees were distributed");
            } catch (bytes memory e) {
                if (_sel(e) == HousePool.FeesFirst.selector) ++feesFirstRefusals;
                else _fail("an undistributed sweep refused for another reason");
            }
            return;
        }
        ++sweepAttempts;
        uint256 c = m.cash();
        uint256 res = m.liability();
        uint256 ret = c > res ? c - res : 0;
        (uint256 cnt0,) = tradedSet();
        uint256 bal0 = usdg.balanceOf(address(hp));
        uint256 free0 = hp.freeCash();
        try m.sweep() {
            isSwept[mAddr] = true;
            pnl += int256(ret) - int256(budgetOf[mAddr]);
            ++sweeps;
            // pool-side I5 anchor: what the pool received and credited is exactly the market's cash above its reserve
            if (usdg.balanceOf(address(hp)) - bal0 != ret || hp.freeCash() - free0 != ret) {
                _fail("the pool did not receive the market's returned cash");
            }
            (uint256 cnt1,) = tradedSet();
            if (cnt0 != 0 && cnt1 == 0) {
                ++windowsOpened;
                myWindow = uint64(block.timestamp);
            }
        } catch {
            _fail("sweep of a final market refused");
        }
    }

    function distribute(uint256 i) external tick {
        _distribute(allMarkets[i % allMarkets.length]);
    }

    function _distribute(address mAddr) internal {
        LMSRMarket m = LMSRMarket(mAddr);
        bool resolved = m.state() == ILMSRMarket.State.Resolved;
        uint256 amount = m.feeEscrow();
        uint256 pot = m.builderFeesTotal() * 500 / 10_000;
        bool pays = resolved && amount != 0;
        if (pays) ++distAttempts;
        try fr.distribute(mAddr) {
            if (pays) {
                poolFees += amount - amount * 1_000 / 10_000 - amount * 500 / 10_000 - pot;
                ++distributions;
            }
        } catch (bytes memory e) {
            if (pays) _fail("distribute of a resolved market refused");
            _note(e);
        }
    }

    /// @dev The keeper's order (spec): distribute every resolved market (the pool refuses the sweep before it), then
    ///      sweep with the traded markets last (the last traded sweep opens the window), then process the queue, then
    ///      list the next day.
    function keeperDay() external tick {
        if (!settled) return;
        ++keeperDays;
        uint256 len = allMarkets.length;
        for (uint256 i; i < len; ++i) {
            if (LMSRMarket(allMarkets[i]).state() == ILMSRMarket.State.Resolved) _distribute(allMarkets[i]);
        }
        for (uint256 pass; pass < 2; ++pass) {
            for (uint256 i; i < len; ++i) {
                address m = allMarkets[i];
                if (isSwept[m] || LMSRMarket(m).state() == ILMSRMarket.State.Trading) continue;
                if ((pass == 1) != hasTraded[m]) continue;
                _sweep(m);
            }
        }
        _processQueue(5);
        _listMonday();
    }

    function payouts(uint256 r) external tick {
        uint256 which = r % 7;
        uint256 x = r / 7;
        if (which == 0) {
            try hp.claimWithdrawal(actors[x % N]) {}
            catch (bytes memory e) {
                _note(e);
            }
        } else if (which == 1) {
            try LMSRMarket(allMarkets[x % allMarkets.length]).claim(actors[(x / 16) % N]) {}
            catch (bytes memory e) {
                _note(e);
            }
        } else if (which == 2) {
            try fr.claimBuilder(builders[x % 2], allMarkets) {}
            catch (bytes memory e) {
                _note(e);
            }
        } else if (which == 3) {
            try fr.claimTreasury() {}
            catch (bytes memory e) {
                _note(e);
            }
        } else if (which == 4) {
            try fr.claimBounty(address(this)) {}
            catch (bytes memory e) {
                _note(e);
            }
        } else {
            try fr.fundBounty(bound(x, 1, 10e6)) {}
            catch (bytes memory e) {
                _note(e);
            }
        }
    }

    function listMonday() external tick {
        _listMonday();
    }

    function _listMonday() internal {
        if (monListed) return;
        try factory.listDay(nvda, mon) returns (address[] memory m2) {
            monListed = true;
            for (uint256 i; i < m2.length; ++i) {
                if (m2[i] != address(0)) _register(m2[i]);
            }
        } catch (bytes memory e) {
            _note(e); // TooEarly, PreviousDayNotFinal, QueuePending, ReferenceStale, BadReferencePrice, NoMarketsOpened
        }
    }

    // ------------------------------------------------------------ internals

    function _lpHoldings() internal view returns (uint256 s) {
        for (uint256 i; i < N; ++i) {
            s += usdg.balanceOf(actors[i]) + hp.owedWithdrawal(actors[i]);
        }
    }

    function _sel(bytes memory e) internal pure returns (bytes4 sel) {
        if (e.length < 4) return bytes4(0);
        assembly {
            sel := mload(add(e, 32))
        }
    }

    function _fail(string memory why) internal {
        unexpected = true;
        if (bytes(failure).length == 0) failure = why;
    }

    /// @dev Named custom errors are expected refusals; a panic or empty revert data is not.
    function _note(bytes memory e) internal {
        bytes4 sel = _sel(e);
        if (sel == bytes4(0)) _fail("empty revert data");
        if (sel == 0x4e487b71) _fail("panic");
    }
}

contract PoolInvariantTest is PoolFixture {
    PoolHandler internal h;
    uint256 internal minOrder = 1e6;
    uint256 internal maxOrder = 200e6;
    uint256 internal maxDeposit = 500_000e6;
    uint256 internal openCap = 1_000_000e6;

    function setUp() public override {
        super.setUp();
        _listFri();
        uint80 rid = _roundAt(NVDA_PRICE, FC - 60); // the close round the handler's settleClose names
        h = new PoolHandler(
            PoolHandler.Wiring({
                hp: hp,
                fr: fr,
                factory: factory,
                so: so,
                usdg: usdg,
                nvda: address(nvda),
                fri: FRI,
                mon: MON,
                fc: FC,
                rid: rid,
                seed: SEED,
                seeder: seeder,
                minOrder: minOrder,
                maxOrder: maxOrder,
                maxDeposit: maxDeposit,
                timelock: timelock,
                guardian: guardian,
                cap: openCap
            })
        );
        targetContract(address(h));
    }

    /// forge-config: default.invariant.runs = 32
    /// forge-config: default.invariant.depth = 100
    /// forge-config: nightly.invariant.runs = 1000
    /// forge-config: nightly.invariant.depth = 200
    /// forge-config: release.invariant.runs = 5000
    /// forge-config: release.invariant.depth = 200
    function invariant_poolLedgerMarksAndSolvency() public view {
        assertEq(
            int256(hp.freeCash() + hp.reserved()),
            int256(h.deposited()) - int256(h.withdrawn()) + h.pnl() + int256(h.poolFees()) + int256(h.booked()),
            "I6"
        );
        uint256 n = h.allMarketsLength();
        Acc memory acc;
        for (uint256 i; i < n; ++i) {
            _checkMarket(h.allMarkets(i), acc);
        }
        uint256 sw = acc.sumWorst;
        uint256 sb = acc.sumBest;
        uint256 res = acc.reserved;
        uint256 traded = acc.traded;
        assertEq(hp.sumWorst(), sw, "I13: sumWorst");
        assertEq(hp.sumBest(), sb, "I13: sumBest");
        assertEq(hp.reserved(), res, "reserved = live budgets");
        assertEq(hp.tradedLiveMarkets(), traded, "I13: tradedLive");
        (uint256 cnt, uint64 from) = h.tradedSet();
        assertEq(cnt, traded, "handler's traded set matches the pool's count");
        assertEq(
            hp.freezeFrom(),
            from,
            "freezeFrom = min (haltTs - 1800) over markets traded since the traded count was last 0"
        );
        assertEq(
            usdg.balanceOf(address(hp)),
            hp.freeCash() + hp.owedTotal() + h.gifts(),
            "every USDG is booked, owed or a gift"
        );
        assertGe(hp.balanceOf(address(hp)), hp.queuedShares(), "the pool holds every queued share");
        assertGe(
            usdg.balanceOf(address(fr)), fr.treasuryOwed() + fr.bountyFund() + fr.builderReserve(), "router solvency"
        );
        assertLe(fr.bountyOwedTotal(), fr.bountyFund(), "bounties owed within the fund");
        assertFalse(h.unexpected(), h.failure());
    }

    struct Acc {
        uint256 sumWorst;
        uint256 sumBest;
        uint256 reserved;
        uint256 traded;
    }

    /// @dev Per-market checks of the pool invariant, accumulating the live markets' figures into `acc`.
    function _checkMarket(address m, Acc memory acc) internal view {
        LMSRMarket mk = LMSRMarket(m);
        assertGe(mk.cash(), mk.liability(), "I5: a market never returns less than nothing");
        assertLe(fr.builderPaid(m), fr.builderPot(m), "I10: builder claims within the pot");
        (uint128 w, uint128 b, uint128 budget, bool live, bool tr) = hp.marketInfo(m);
        assertEq(live, !h.isSwept(m), "I13: live iff not swept");
        assertEq(uint256(budget), h.budgetOf(m), "I13: stored budget is the market's budget");
        assertEq(tr, h.hasTraded(m), "I13: traded flag matches the handler's record");
        if (!live) {
            if (mk.state() == ILMSRMarket.State.Resolved) {
                assertEq(mk.feeEscrow(), 0, "a swept resolved market's fees were distributed first");
            }
            return;
        }
        acc.sumWorst += w;
        acc.sumBest += b;
        acc.reserved += budget;
        if (tr) ++acc.traded;
        assertLe(uint256(w), uint256(b), "worst <= best");
        if (mk.state() == ILMSRMarket.State.Trading) _checkMarks(m, w, b);
    }

    /// @dev I13 from the shares outstanding: best = cash − min_k Σ shares, worst = cash − max_k Σ shares, and the
    ///      market's own liability is max_k Σ shares.
    function _checkMarks(address m, uint128 w, uint128 b) internal view {
        (uint256 lo, uint256 hi) = h.shareExtremes(m);
        (uint256 llo, uint256 lhi) = h.ledgerExtremes(m);
        uint256 c = LMSRMarket(m).cash();
        assertEq(lo, llo, "shares read from the market match the handler's ledger (min)");
        assertEq(hi, lhi, "shares read from the market match the handler's ledger (max)");
        assertEq(uint256(b), c - lo, "I13: best = cash - min_k sum shares");
        assertEq(uint256(w), c - hi, "I13: worst = cash - max_k sum shares");
        assertEq(LMSRMarket(m).liability(), hi, "liability = max_k sum shares");
    }

    /// @dev Anti-vacuity: each count is checked only against attempts made while the state was possible, never
    ///      against runs that did not try.
    function afterInvariant() public virtual {
        if (vm.envOr("LOG_TRADES", false)) {
            emit log_named_uint("tradable attempts", h.tradableAttempts());
            emit log_named_uint("trades", h.trades());
            emit log_named_uint("deposits of others", h.othersDeposits());
            emit log_named_uint("refused", h.othersRefused());
            emit log_named_uint("instant exits", h.instantExits());
            emit log_named_uint("queue payouts", h.queuePaid());
            emit log_named_uint("requests too small", h.tooSmall());
            emit log_named_uint("stampedes", h.stampedes());
        }
        if (h.tradableAttempts() >= 10) assertGt(h.trades(), 0, "no trade succeeded although trades were possible");
        if (h.depositAttempts() >= 5) assertGt(h.deposits(), 0, "no deposit succeeded although deposits were open");
        if (h.sweepAttempts() > 0) assertGt(h.sweeps(), 0, "no sweep succeeded although a market was final");
        if (h.distAttempts() > 0) assertGt(h.distributions(), 0, "no distribution although fees were pending");
        if (h.payExpected() > 0) assertGt(h.queuePaid(), 0, "no queue payout although one was due");
        assertEq(h.frozenRefusals(), h.frozenAttempts(), "every frozen deposit was refused DepositsFrozen");
        assertEq(h.feesFirstRefusals(), h.feesFirstAttempts(), "every sweep ahead of its fees was refused FeesFirst");
        assertEq(h.cappedExits(), h.capExpected(), "every over-cap instant exit was refused");
    }

    function _buys() internal {
        for (uint256 i; i < 12; ++i) {
            h.buy(i, i, uint8(i), maxOrder / 40 + i * (maxOrder / 200), i);
        }
    }

    /// @dev Drives every path once, in the keeper's order, so a regression shows even if a campaign misses it.
    function test_handler_reachesEveryPath() public {
        h.deposit(0, _scaled(10_000));
        h.requestWithdraw(0, _scaled(6_000) + 1); // made before the window reopens: matures at the last traded sweep
        _buys();
        assertGe(h.trades(), 10);
        h.withdrawInstant(0, _scaled(500) + 1);
        assertEq(h.instantExits(), 1, "the instant exit succeeded");
        h.withdrawInstant(6, 0); // the seeder's whole position: over the free-cash cap while budgets are out
        assertEq(h.cappedExits(), 1);
        h.settle(0); // 12 trades and r % 3 == 0: warps to the close and settles
        assertTrue(h.settled());
        h.deposit(1, _scaled(1_000)); // traded markets are unswept past the freeze point
        assertEq(h.frozenRefusals(), 1);
        h.sweep(0); // a resolved market with fees in escrow: refused until distributed
        assertEq(h.feesFirstRefusals(), 1);
        assertEq(h.sweeps(), 0);
        for (uint256 i; i < h.allMarketsLength(); ++i) {
            h.distribute(i);
            h.payouts(1 + 7 * (i + 16 * i));
        }
        assertGt(h.distributions(), 0);
        assertEq(h.sweeps(), 0, "distribution comes before the sweeps");
        h.processQueue(5); // markets still trading
        assertEq(hp.queueHead(), 0);
        for (uint256 i; i < 7; ++i) {
            h.sweep(i);
        }
        assertEq(h.sweeps(), 7);
        assertEq(h.windowsOpened(), 1);
        h.processQueue(5);
        assertEq(hp.queueHead(), 1, "the queued exit was paid");
        assertEq(h.queuePaid(), 1);
        h.payouts(2);
        h.payouts(3);
        h.payouts(4);
        h.payouts(5);
        h.listMonday();
        assertTrue(h.monListed());
        h.gift(1, _scaled(400));
        h.book(1); // refused: not the depositor
        h.book(0);
        assertEq(h.bookings(), 1);
        invariant_poolLedgerMarksAndSolvency();
        assertFalse(h.unexpected(), h.failure());
    }

    function test_keeperDay_doesTheSpecOrder() public {
        h.deposit(0, _scaled(10_000));
        h.requestWithdraw(0, _scaled(6_000) + 1);
        _buys();
        h.settle(0);
        h.keeperDay();
        assertEq(h.keeperDays(), 1);
        assertEq(h.sweeps(), 7);
        assertGt(h.distributions(), 0);
        assertEq(h.windowsOpened(), 1);
        assertEq(hp.queueHead(), 1, "the queued exit was paid");
        assertTrue(h.monListed());
        invariant_poolLedgerMarksAndSolvency();
        assertFalse(h.unexpected(), h.failure());
    }
}

/// @notice The same with markets of 4 USDG and a pool of 100. Orders go from 1 base unit to 2 shares, and
///         strangers hold up to 99% of the pool.
/// forge-config: default.invariant.runs = 32
/// forge-config: default.invariant.depth = 100
/// forge-config: nightly.invariant.runs = 1000
/// forge-config: nightly.invariant.depth = 200
/// forge-config: release.invariant.runs = 5000
/// forge-config: release.invariant.depth = 200
contract PoolInvariantSmallTest is PoolInvariantTest {
    constructor() {
        (BUDGET, SEED, MAX_BUDGET_BPS) = (4e6, 100e6, 500);
        (minOrder, maxOrder, maxDeposit, openCap) = (1, 2e6, 3_000e6, 10_000e6);
    }
}
