// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {StockViews} from "../../src/base/StockViews.sol";
import {IB20Factory, IOracleRegistry} from "../../src/interfaces/external/IB20.sol";
import {MockB20, MockB20Factory, MockOracleRegistry} from "../mocks/MockB20.sol";
import {MockBeacon} from "../mocks/MockBeacon.sol";
import {MockStockToken} from "../mocks/MockStockToken.sol";
import {PoolFixture} from "./PoolFixture.sol";

/// @notice Closari on Base: the real contracts with a view of a B20 stock token in the place of the token. `nvda` is the
///         view, so its setters do not exist: change `b20` and `registry` instead.
abstract contract BaseStockFixture is PoolFixture {
    MockB20 internal b20;
    MockB20Factory internal b20Factory;
    MockOracleRegistry internal registry;
    StockViews internal hub;

    function _stock() internal override returns (MockBeacon, MockStockToken) {
        b20 = new MockB20("NVDAc", 1000537939576369481);
        b20Factory = new MockB20Factory();
        registry = new MockOracleRegistry();
        hub = _hub(registry);
        b20Factory.setInitialized(address(b20), true);
        return (MockBeacon(address(hub)), MockStockToken(hub.create(address(b20))));
    }

    function _hub(MockOracleRegistry r) internal returns (StockViews) {
        return new StockViews(IB20Factory(address(b20Factory)), IOracleRegistry(address(r)), timelock);
    }
}
