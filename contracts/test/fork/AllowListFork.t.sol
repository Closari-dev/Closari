// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {StockTokenAllowList} from "../../src/StockTokenAllowList.sol";
import {StockView} from "../../src/base/StockView.sol";
import {StockViews} from "../../src/base/StockViews.sol";
import {IStockTokenAllowList} from "../../src/interfaces/IStockTokenAllowList.sol";
import {MockB20} from "../mocks/MockB20.sol";
import {BaseFork} from "../utils/BaseFork.sol";
import {AggregatorV3Interface} from "@chainlink/AggregatorV3Interface.sol";

/// @notice The allow-list with the hub as its beacon, the real oracle registry and the real feeds of Base.
contract AllowListForkTest is BaseFork {
    StockViews internal hub;
    StockTokenAllowList internal list;

    function setUp() public {
        _selectFork();
        if (!enabled) return;
        hub = _hub(address(this));
        list = new StockTokenAllowList(address(hub), hub.VIEW_CODEHASH(), address(this));
    }

    /// @dev Each stock of the launch has its addresses, and each known stock its volatility and its strike step.
    function test_theAssetsFileIsWhole() public onlyFork {
        string[] memory launch = _tickers();
        for (uint256 i; i < launch.length; ++i) {
            assertTrue(vm.keyExistsJson(cfg, string.concat(".assets.", launch[i])), launch[i]);
        }
        string[] memory known = _knownTickers();
        assertGe(known.length, launch.length);
        assertEq(vm.parseJsonKeys(cfg, ".volBps").length, known.length);
        assertEq(vm.parseJsonKeys(cfg, ".tickPrice8").length, known.length);
        for (uint256 i; i < known.length; ++i) {
            assertTrue(vm.keyExistsJson(cfg, string.concat(".volBps.", known[i])), known[i]);
            assertTrue(vm.keyExistsJson(cfg, string.concat(".tickPrice8.", known[i])), known[i]);
        }
    }

    /// @dev Every B20 token has the same code hash, so the token itself is never what the list takes.
    function test_theTokensThemselvesAreRefused() public onlyFork {
        bytes32 stub = vm.parseJsonBytes32(chainCfg, ".stockToken.codeHash");
        string[] memory tickers = _knownTickers();
        for (uint256 i; i < tickers.length; ++i) {
            address token = vm.parseJsonAddress(cfg, string.concat(".assets.", tickers[i], ".token"));
            assertEq(token.codehash, stub, tickers[i]);
            assertFalse(list.isGenuine(token), tickers[i]);
        }
        assertFalse(list.isGenuine(USDC));
    }

    function test_lookalikesRejected() public onlyFork {
        (MockB20 token, address view_) = _mockStock(hub, "NVDA");
        assertTrue(list.isGenuine(view_));
        assertFalse(list.isGenuine(_hub(address(this)).create(address(token))), "another hub's view");
    }

    /// @dev The real registry answers through the view: the token's multiplier, and no pause.
    function test_theRealRegistryAnswersThroughTheView() public onlyFork {
        (MockB20 token, address view_) = _mockStock(hub, "NVDA");
        assertFalse(StockView(view_).oraclePaused());
        (uint256 multiplier,) = StockView(view_).registry().getOracleParams(address(token));
        assertEq(multiplier, StockView(view_).uiMultiplier());
        assertEq(_registry().codehash, vm.parseJsonBytes32(chainCfg, ".oracleRegistry.codeHash"));
    }

    function test_launchFeeds_eightDecimalsNamedAndLive() public onlyFork {
        string[] memory tickers = _knownTickers();
        for (uint256 i; i < tickers.length; ++i) {
            AggregatorV3Interface f = AggregatorV3Interface(_feed(tickers[i]));
            assertEq(f.decimals(), 8, tickers[i]);
            bytes32 d = keccak256(bytes(f.description()));
            assertTrue(
                d == keccak256(bytes(string.concat("Coinbase ", tickers[i])))
                    || d == keccak256(bytes(string.concat("Coinbase ", tickers[i], " / USD"))),
                f.description()
            );
            (, int256 answer,,,) = f.latestRoundData();
            assertGt(answer, 0, tickers[i]);
        }
    }

    function test_setAsset_viewsAndRealFeeds() public onlyFork {
        string[] memory tickers = _knownTickers();
        for (uint256 i; i < tickers.length; ++i) {
            (, address view_) = _mockStock(hub, tickers[i]);
            list.setAsset(
                view_,
                IStockTokenAllowList.Asset({
                    clFeed: _feed(tickers[i]),
                    tickPrice8: _tick(tickers[i]),
                    tieBandBps: 50,
                    volBps: 300,
                    budgetAbove: 3e6,
                    budgetRange: 3e6,
                    listed: true
                })
            );
            assertTrue(list.asset(view_).listed, tickers[i]);
        }
    }
}
