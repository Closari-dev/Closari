// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";

interface IUsdgAdmin {
    function owner() external view returns (address);
    function paused() external view returns (bool);
    function pause() external;
    function freeze(address account) external;
    function isFrozen(address account) external view returns (bool);
    function grantRole(bytes32 role, address account) external;
    function balanceOf(address account) external view returns (uint256);
}

/// @notice What real USDG on chain 4663 returns when it refuses a transfer. `HousePool.allocate` bubbles
///         these bytes and `MarketFactory` treats empty revert data as `AllocationFailed` and any non-empty
///         revert as a skip, so a refusal must never be empty.
///         Runs against chain 4663: `RPC_4663` (archive RPC for a pinned `FORK_BLOCK`; else `latest`).
contract UsdgRefusalForkTest is Test {
    address constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    /// @dev OpenZeppelin AccessControl roles read from USDG's revert data on `pause()` and `freeze(address)`.
    bytes32 constant PAUSE_ROLE = 0x139c2898040ef16910dc9f44dc697df79363da767d8bc92f2e310312b816e46d;
    bytes32 constant FREEZE_ROLE = 0xe3e4f9d7569515307c0cdec302af069a93c9e33f325269bac70e6e22465a9796;

    address internal sender = makeAddr("sender");
    address internal recipient = makeAddr("recipient");
    bool internal enabled;

    function setUp() public {
        string memory rpc = vm.envOr("RPC_4663", string(""));
        enabled = bytes(rpc).length != 0;
        if (!enabled) return;
        uint256 blk = vm.envOr("FORK_BLOCK", uint256(0));
        if (blk == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, blk);
        deal(USDG, sender, 1_000e6);
        assertEq(IUsdgAdmin(USDG).balanceOf(sender), 1_000e6, "funding the sender");
    }

    modifier onlyFork() {
        if (!enabled) vm.skip(true);
        _;
    }

    function _transfer(address from, address to, uint256 amount) internal returns (bool ok, bytes memory data) {
        vm.prank(from);
        (ok, data) = USDG.call(abi.encodeWithSignature("transfer(address,uint256)", to, amount));
    }

    function _grant(bytes32 role) internal {
        IUsdgAdmin usdg = IUsdgAdmin(USDG);
        address admin = usdg.owner();
        vm.prank(admin);
        usdg.grantRole(role, address(this));
    }

    function _assertRefusedNonEmpty(bool ok, bytes memory data, string memory what) internal pure {
        assertFalse(ok, what);
        assertGt(data.length, 0, string.concat(what, ": revert data must be non-empty"));
    }

    function test_transferWorks_baseline() public onlyFork {
        (bool ok,) = _transfer(sender, recipient, 10e6);
        assertTrue(ok);
        assertEq(IUsdgAdmin(USDG).balanceOf(recipient), 10e6);
    }

    function test_unfundedTransfer_revertsNonEmpty() public onlyFork {
        (bool ok, bytes memory data) = _transfer(recipient, sender, 1);
        _assertRefusedNonEmpty(ok, data, "unfunded");
        emit log_named_bytes("unfunded revert data", data);
    }

    function test_pausedTransfer_revertsNonEmpty() public onlyFork {
        _grant(PAUSE_ROLE);
        IUsdgAdmin(USDG).pause();
        assertTrue(IUsdgAdmin(USDG).paused());
        (bool ok, bytes memory data) = _transfer(sender, recipient, 10e6);
        _assertRefusedNonEmpty(ok, data, "paused");
        emit log_named_bytes("paused revert data", data);
    }

    function test_frozenSender_revertsNonEmpty() public onlyFork {
        _grant(FREEZE_ROLE);
        IUsdgAdmin(USDG).freeze(sender);
        assertTrue(IUsdgAdmin(USDG).isFrozen(sender));
        (bool ok, bytes memory data) = _transfer(sender, recipient, 10e6);
        _assertRefusedNonEmpty(ok, data, "frozen sender");
        emit log_named_bytes("frozen sender revert data", data);
    }

    function test_frozenRecipient_revertsNonEmpty() public onlyFork {
        _grant(FREEZE_ROLE);
        IUsdgAdmin(USDG).freeze(recipient);
        (bool ok, bytes memory data) = _transfer(sender, recipient, 10e6);
        _assertRefusedNonEmpty(ok, data, "frozen recipient");
        emit log_named_bytes("frozen recipient revert data", data);
    }
}
