// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {LaunchInput} from "../../script/LaunchInput.sol";
import {DeployMainnetHarness, LaunchFixture} from "../utils/LaunchFixture.sol";

/// @notice The mainnet deploy on a copy of chain 4663: the real USDG, Permit2, beacon, stock tokens and feeds, with the
///         pinned code hashes of config/chain.4663.json. It shows that the script's refusals let the real chain through. Only
///         the accounts and the multisigs are made up. Runs with `RPC_4663`.
contract DeployMainnetForkTest is LaunchFixture {
    bool internal enabled;

    function setUp() public override {
        string memory rpc = vm.envOr("RPC_4663", string(""));
        enabled = bytes(rpc).length != 0;
        if (!enabled) return;
        // Made outside the fork: with its constructor data it is larger than a block of some nodes.
        script = new DeployMainnetHarness();
        vm.makePersistent(address(script));
        uint256 blk = vm.envOr("FORK_BLOCK", uint256(0));
        if (blk == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, blk);

        string memory chain = vm.readFile("config/chain.4663.json");
        string memory scanned = vm.readFile("deployments/4663-assets.json");
        string memory config = vm.readFile("config/assets.4663.json");
        _accounts();
        input.usdg = _pinned(chain, ".usdg");
        input.permit2 = _pinned(chain, ".permit2");
        input.beacon = _pinned(chain, ".beacon");
        input.stockToken = LaunchInput.Pinned(
            vm.parseJsonAddress(config, ".assets.NVDA.token"), vm.parseJsonBytes32(scanned, ".proxyCodehash")
        );
        string[] memory tickers = vm.parseJsonStringArray(config, ".tickers");
        for (uint256 k; k < tickers.length; ++k) {
            string memory key = string.concat(".assets.", tickers[k]);
            input.assets
                .push(
                    LaunchInput.Asset({
                        ticker: tickers[k],
                        token: vm.parseJsonAddress(config, string.concat(key, ".token")),
                        clFeed: vm.parseJsonAddress(config, string.concat(key, ".clFeed")),
                        tickPrice8: vm.parseJsonUint(config, ".tickPrice8")
                    })
                );
        }
    }

    function _pinned(string memory json, string memory key) internal pure returns (LaunchInput.Pinned memory) {
        return LaunchInput.Pinned({
            at: vm.parseJsonAddress(json, string.concat(key, ".address")),
            codehash: vm.parseJsonBytes32(json, string.concat(key, ".codeHash"))
        });
    }

    function test_theRealChainPassesEveryRefusal() public {
        vm.skip(!enabled, "RPC_4663 is not set");
        LaunchInput.Deployed memory d = script.deploy(input, deployer);
        assertEq(abi.encode(d), abi.encode(LaunchInput.predict(deployer, stakingDeployer)));
    }
}
