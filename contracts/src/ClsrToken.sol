// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {ERC20} from "solady/tokens/ERC20.sol";

/// @notice The $CLSR stand-in for local chains and tests: a fixed-supply ERC-20 with EIP-2612 (M7 spec §5). The launch
///         token comes from elsewhere, and ClsrStaking does not rely on it behaving like this one. The constructor mints the whole supply once to the
///         distribution multisig. No owner, mint, admin burn, pause or blocklist exists. It confers base-fee discounts
///         through ClsrStaking only; it receives no fees.
contract ClsrToken is ERC20 {
    error ZeroAmount();
    error ZeroAddress();

    constructor(uint256 supply, address recipient) {
        if (supply == 0) revert ZeroAmount();
        if (recipient == address(0)) revert ZeroAddress();
        _mint(recipient, supply);
    }

    function name() public pure override returns (string memory) {
        return "Closari";
    }

    function symbol() public pure override returns (string memory) {
        return "CLSR";
    }

    function _constantNameHash() internal pure override returns (bytes32) {
        return keccak256("Closari");
    }

    /// @dev Plain, revocable allowances: Permit2 gets no built-in infinite allowance.
    function _givePermit2InfiniteAllowance() internal pure override returns (bool) {
        return false;
    }
}
