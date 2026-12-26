// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {StockViews} from "../../src/base/StockViews.sol";
import {IB20Factory, IOracleRegistry} from "../../src/interfaces/external/IB20.sol";
import {MockB20, MockB20Factory} from "../mocks/MockB20.sol";
import {Test} from "forge-std/Test.sol";

/// @notice A copy of Base with `RPC_8453` (an archive node for a pinned `FORK_BLOCK_8453`; else the newest block). Real: USDC,
///         Permit2, the Chainlink feeds, Coinbase's oracle registry, the Safe contracts. Not real: the B20 stock tokens and
///         their factory, because forge does not know Base's precompiles. A MockB20 stands for a token, and the mock
///         factory's code at the real factory's empty address. scripts/base/live-probe.ts runs the same calls with the real
///         ones on the chain itself.
abstract contract BaseFork is Test {
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant B20_FACTORY = 0xB20f000000000000000000000000000000000000;

    bool internal enabled;
    string internal cfg;
    string internal chainCfg;

    function _selectFork() internal {
        string memory rpc = vm.envOr("RPC_8453", string(""));
        enabled = bytes(rpc).length != 0;
        if (!enabled) return;
        uint256 blk = vm.envOr("FORK_BLOCK_8453", uint256(0));
        if (blk == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, blk);
        assertEq(block.chainid, 8453, "RPC_8453 is not Base");
        cfg = vm.readFile(string.concat(vm.projectRoot(), "/config/assets.8453.json"));
        chainCfg = vm.readFile(string.concat(vm.projectRoot(), "/config/chain.8453.json"));
    }

    modifier onlyFork() {
        vm.skip(!enabled, "RPC_8453 is not set");
        _;
    }

    /// @dev The stocks of the launch.
    function _tickers() internal view returns (string[] memory) {
        return vm.parseJsonStringArray(cfg, ".tickers");
    }

    /// @dev These, and the ones that join later: in `assets` and not in `tickers`.
    function _knownTickers() internal view returns (string[] memory) {
        return vm.parseJsonKeys(cfg, ".assets");
    }

    function _feed(string memory ticker) internal view returns (address) {
        return vm.parseJsonAddress(cfg, string.concat(".assets.", ticker, ".clFeed"));
    }

    function _tick(string memory ticker) internal view returns (uint32) {
        return uint32(vm.parseJsonUint(cfg, string.concat(".tickPrice8.", ticker)));
    }

    function _registry() internal view returns (address) {
        return vm.parseJsonAddress(chainCfg, ".oracleRegistry.address");
    }

    /// @dev The hub with the real registry. The mock factory has storage, so it is etched before its first use.
    function _hub(address timelock) internal returns (StockViews) {
        if (B20_FACTORY.code.length == 0) vm.etch(B20_FACTORY, type(MockB20Factory).runtimeCode);
        return new StockViews(IB20Factory(B20_FACTORY), IOracleRegistry(_registry()), timelock);
    }

    /// @dev A mock token and its view. The real registry reads the token's multiplier and its own pause flag.
    function _mockStock(StockViews hub, string memory ticker) internal returns (MockB20 token, address view_) {
        token = new MockB20(string.concat(ticker, "c"), 1001250567336180055);
        MockB20Factory(B20_FACTORY).setInitialized(address(token), true);
        view_ = hub.create(address(token));
    }
}
