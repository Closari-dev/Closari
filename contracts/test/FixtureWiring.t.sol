// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Fixture} from "./utils/Fixture.sol";
import {SettlementFixture} from "./utils/SettlementFixture.sol";

/// @notice The fixture's nonce predictions: calendar, allow-list, pool, router, oracle, factory (M7 spec §8).
contract FixtureWiringTest is Fixture {
    function test_deployOrder_mocksWired() public view {
        assertEq(poolAddr, address(pool));
        assertEq(routerAddr, address(router));
        assertEq(address(factory.pool()), poolAddr);
        assertEq(address(factory.router()), routerAddr);
        assertEq(address(factory.oracle()), oracleAddr);
        assertEq(address(calendar.factory()), address(factory));
    }
}

contract SettlementFixtureWiringTest is SettlementFixture {
    function test_oracleUsesTheFixtureRouter() public view {
        assertEq(address(so.router()), routerAddr);
        assertEq(address(so.factory()), address(factory));
        assertEq(address(factory.oracle()), address(so));
    }
}
