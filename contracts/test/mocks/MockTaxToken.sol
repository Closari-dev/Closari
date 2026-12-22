// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {ERC20} from "solady/tokens/ERC20.sol";

/// @notice An 18-decimal ERC-20 that burns a settable share of every transfer: the sender pays `amount`, the receiver
///         gets `amount` less the cut. Balances never shrink on their own.
contract MockTaxToken is ERC20 {
    uint256 public cutBps;

    function name() public pure override returns (string memory) {
        return "Tax";
    }

    function symbol() public pure override returns (string memory) {
        return "TAX";
    }

    function setCut(uint256 bps) external {
        require(bps <= 10_000, "cut above 100%");
        cutBps = bps;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function transfer(address to, uint256 amount) public override returns (bool) {
        super.transfer(to, amount);
        _burn(to, amount * cutBps / 10_000);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) public virtual override returns (bool) {
        super.transferFrom(from, to, amount);
        _burn(to, amount * cutBps / 10_000);
        return true;
    }
}
