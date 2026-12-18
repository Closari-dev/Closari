// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

/// @notice The one factory view the router reads.
contract StubFactory {
    mapping(address => bool) public isMarket;

    function set(address market, bool v) external {
        isMarket[market] = v;
    }
}
