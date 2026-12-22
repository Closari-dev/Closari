// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {HousePool} from "../src/HousePool.sol";
import {MockUSDG} from "./mocks/MockUSDG.sol";
import {Test} from "forge-std/Test.sol";
import {ReentrancyGuardTransient} from "solady/utils/ReentrancyGuardTransient.sol";

/// @notice USDG with a hook that its issuer could add: it calls somebody before the balance moves.
contract HookUSDG is MockUSDG {
    BookingDepositor internal hook;

    function setHook(BookingDepositor h) external {
        hook = h;
    }

    function transfer(address to, uint256 amount) public override returns (bool) {
        if (address(hook) != address(0)) hook.onTransfer();
        return super.transfer(to, amount);
    }
}

/// @notice A depositor that tries to book from inside another call of the pool.
contract BookingDepositor {
    HousePool public pool;
    uint256 public tries;
    uint256 public booked;
    bytes4 public refusal;

    function fund(HousePool pool_, MockUSDG usdg, uint256 amount, address receiver) external {
        pool = pool_;
        usdg.approve(address(pool_), amount);
        pool_.deposit(amount, receiver, 0);
    }

    function onTransfer() external {
        ++tries;
        try pool.bookTransfer() returns (uint256 amount) {
            booked += amount;
        } catch (bytes memory e) {
            refusal = bytes4(e);
        }
    }
}

/// @notice `bookTransfer` compares the pool's balance with its books, and the two differ in the middle of every payout:
///         the books are written before the USDG leaves. A booking there would count money that is on its way out. USDG
///         calls nobody today; the guard holds even if its issuer changed that.
contract HousePoolReentrancyTest is Test {
    HookUSDG internal usdg;
    HousePool internal hp;
    BookingDepositor internal depositor;
    address internal factory = makeAddr("factory");
    address internal lp = makeAddr("lp");

    function setUp() public {
        vm.warp(1_795_000_000);
        usdg = new HookUSDG();
        depositor = new BookingDepositor();
        hp = new HousePool(address(usdg), makeAddr("router"), factory, makeAddr("timelock"), address(depositor));
        usdg.mint(address(depositor), 100_000e6);
        depositor.fund(hp, usdg, 100_000e6, lp);
        usdg.setHook(depositor);
    }

    function _assertRefused(uint256 cash) internal view {
        assertEq(depositor.tries(), 1, "the hook ran");
        assertEq(depositor.booked(), 0, "nothing was booked in the middle of a payout");
        assertEq(depositor.refusal(), ReentrancyGuardTransient.Reentrancy.selector);
        assertEq(hp.freeCash(), cash);
        assertEq(usdg.balanceOf(address(hp)), cash + hp.owedTotal(), "the books match the balance");
    }

    function test_bookTransfer_insideAnInstantExit_isRefused() public {
        vm.prank(lp);
        uint256 out = hp.withdrawInstant(10_000e6, lp, 0);
        _assertRefused(100_000e6 - out);
    }

    function test_bookTransfer_insideAQueuePayout_isRefused() public {
        vm.prank(lp);
        hp.requestWithdraw(10_000e6, lp);
        vm.warp(block.timestamp + 24 hours);
        hp.processQueue(1);
        _assertRefused(90_000e6);
    }

    function test_bookTransfer_insideABudgetPayment_isRefused() public {
        vm.prank(factory);
        hp.allocate(makeAddr("market"), 750e6);
        _assertRefused(99_250e6);
    }
}
