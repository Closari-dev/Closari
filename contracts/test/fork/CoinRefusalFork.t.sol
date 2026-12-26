// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {BaseFork} from "../utils/BaseFork.sol";

interface IUsdcAdmin {
    function pauser() external view returns (address);
    function paused() external view returns (bool);
    function pause() external;
    function blacklister() external view returns (address);
    function blacklist(address account) external;
    function isBlacklisted(address account) external view returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @notice What the real USDC on Base returns when it refuses a transfer. `HousePool.allocate` bubbles these bytes and
///         `MarketFactory` treats empty revert data as `AllocationFailed` and any other revert as a skip, so a refusal must
///         never be empty.
contract CoinRefusalForkTest is BaseFork {
    address internal sender = makeAddr("sender");
    address internal recipient = makeAddr("recipient");

    function setUp() public {
        _selectFork();
        if (!enabled) return;
        deal(USDC, sender, 1_000e6);
        assertEq(IUsdcAdmin(USDC).balanceOf(sender), 1_000e6, "funding the sender");
    }

    function _transfer(address from, address to, uint256 amount) internal returns (bool ok, bytes memory data) {
        vm.prank(from);
        (ok, data) = USDC.call(abi.encodeWithSignature("transfer(address,uint256)", to, amount));
    }

    function _blacklist(address who) internal {
        vm.prank(IUsdcAdmin(USDC).blacklister());
        IUsdcAdmin(USDC).blacklist(who);
        assertTrue(IUsdcAdmin(USDC).isBlacklisted(who));
    }

    function _assertRefused(bool ok, bytes memory data, string memory reason) internal pure {
        assertFalse(ok, reason);
        assertEq(data, abi.encodeWithSignature("Error(string)", reason));
    }

    function test_transferWorks_baseline() public onlyFork {
        (bool ok,) = _transfer(sender, recipient, 10e6);
        assertTrue(ok);
        assertEq(IUsdcAdmin(USDC).balanceOf(recipient), 10e6);
    }

    function test_unfundedTransfer_revertsNonEmpty() public onlyFork {
        (bool ok, bytes memory data) = _transfer(recipient, sender, 1);
        _assertRefused(ok, data, "ERC20: transfer amount exceeds balance");
    }

    function test_pausedTransfer_revertsNonEmpty() public onlyFork {
        vm.prank(IUsdcAdmin(USDC).pauser());
        IUsdcAdmin(USDC).pause();
        assertTrue(IUsdcAdmin(USDC).paused());
        (bool ok, bytes memory data) = _transfer(sender, recipient, 10e6);
        _assertRefused(ok, data, "Pausable: paused");
    }

    function test_blacklistedSender_revertsNonEmpty() public onlyFork {
        _blacklist(sender);
        (bool ok, bytes memory data) = _transfer(sender, recipient, 10e6);
        _assertRefused(ok, data, "Blacklistable: account is blacklisted");
    }

    function test_blacklistedRecipient_revertsNonEmpty() public onlyFork {
        _blacklist(recipient);
        (bool ok, bytes memory data) = _transfer(sender, recipient, 10e6);
        _assertRefused(ok, data, "Blacklistable: account is blacklisted");
    }
}
