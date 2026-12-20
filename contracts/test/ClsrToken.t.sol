// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {ClsrToken} from "../src/ClsrToken.sol";
import {Test, Vm} from "forge-std/Test.sol";
import {ERC20} from "solady/tokens/ERC20.sol";

contract ClsrTokenTest is Test {
    bytes32 internal constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");
    uint256 internal constant SUPPLY = 1_000_000_000e18;
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;

    address internal distributor = makeAddr("distributor");
    ClsrToken internal tok;

    function setUp() public {
        tok = new ClsrToken(SUPPLY, distributor);
    }

    function test_metadata() public view {
        assertEq(tok.name(), "Closari");
        assertEq(tok.symbol(), "CLSR");
        assertEq(tok.decimals(), 18);
    }

    function test_supplyMintedOnceToTheRecipient() public {
        vm.recordLogs();
        ClsrToken t = new ClsrToken(SUPPLY, distributor);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 mints;
        for (uint256 i; i < logs.length; ++i) {
            if (
                logs[i].emitter == address(t) && logs[i].topics[0] == keccak256("Transfer(address,address,uint256)")
                    && logs[i].topics[1] == bytes32(0)
            ) ++mints;
        }
        assertEq(mints, 1);
        assertEq(t.totalSupply(), SUPPLY);
        assertEq(t.balanceOf(distributor), SUPPLY);
    }

    function test_constructorRejectsZeroSupply() public {
        vm.expectRevert(ClsrToken.ZeroAmount.selector);
        new ClsrToken(0, distributor);
    }

    function test_constructorRejectsZeroRecipient() public {
        vm.expectRevert(ClsrToken.ZeroAddress.selector);
        new ClsrToken(SUPPLY, address(0));
    }

    /// No owner, mint, admin burn, pause or blocklist exists: every such call has no matching function.
    function test_noPrivilegedFunction() public {
        bytes[] memory calls = new bytes[](10);
        calls[0] = abi.encodeWithSignature("mint(address,uint256)", address(this), 1);
        calls[1] = abi.encodeWithSignature("burn(uint256)", 1);
        calls[2] = abi.encodeWithSignature("burn(address,uint256)", distributor, 1);
        calls[3] = abi.encodeWithSignature("burnFrom(address,uint256)", distributor, 1);
        calls[4] = abi.encodeWithSignature("pause()");
        calls[5] = abi.encodeWithSignature("unpause()");
        calls[6] = abi.encodeWithSignature("owner()");
        calls[7] = abi.encodeWithSignature("transferOwnership(address)", address(this));
        calls[8] = abi.encodeWithSignature("blacklist(address)", distributor);
        calls[9] = abi.encodeWithSignature("setBlocked(address,bool)", distributor, true);
        address[2] memory callers = [address(this), distributor]; // the deployer and the recipient
        for (uint256 c; c < callers.length; ++c) {
            for (uint256 i; i < calls.length; ++i) {
                vm.prank(callers[c]);
                (bool ok, bytes memory ret) = address(tok).call(calls[i]);
                assertFalse(ok);
                assertEq(ret.length, 0); // an unmatched selector with no fallback reverts with empty data
            }
        }
        assertEq(tok.totalSupply(), SUPPLY);
        assertEq(tok.balanceOf(distributor), SUPPLY);
    }

    function test_domainSeparator() public view {
        bytes32 want = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Closari"),
                keccak256("1"),
                block.chainid,
                address(tok)
            )
        );
        assertEq(tok.DOMAIN_SEPARATOR(), want);
    }

    function test_permit() public {
        uint256 pk = 0xA11CE;
        address owner = vm.addr(pk);
        address spender = makeAddr("spender");
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                tok.DOMAIN_SEPARATOR(),
                keccak256(abi.encode(PERMIT_TYPEHASH, owner, spender, 5e18, 0, deadline))
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        tok.permit(owner, spender, 5e18, deadline, v, r, s);
        assertEq(tok.allowance(owner, spender), 5e18);
        assertEq(tok.nonces(owner), 1);
        vm.expectRevert(ERC20.InvalidPermit.selector);
        tok.permit(owner, spender, 5e18, deadline, v, r, s); // replay: the nonce has moved
        vm.warp(deadline + 1);
        vm.expectRevert(ERC20.PermitExpired.selector);
        tok.permit(owner, spender, 5e18, deadline, v, r, s);
    }

    function test_permit2HasNoBuiltInAllowance() public view {
        assertEq(tok.allowance(distributor, PERMIT2), 0);
    }
}
