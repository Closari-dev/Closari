// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {LaunchChecks} from "../../script/LaunchChecks.sol";
import {LaunchInput} from "../../script/LaunchInput.sol";
import {DeployMainnetHarness, ISafeSetup, LaunchFixture} from "../utils/LaunchFixture.sol";

interface ISafeFactory {
    function createProxyWithNonce(address singleton, bytes memory initializer, uint256 saltNonce)
        external
        returns (address proxy);
}

/// @dev A Safe's setup may run any code as the Safe. This one makes the Safe call itself with the given data.
contract CallsItself {
    fallback() external {
        (bool ok,) = address(this).call(msg.data);
        require(ok, "call");
    }
}

/// @notice The mainnet deploy on a copy of Base: the real USDC, Permit2, oracle registry, stock tokens and feeds, with the
///         pinned code hashes of config/chain.8453.json. The multisigs are Safes that the real factories of the chain make.
///         It shows that the script's refusals let the real chain through. Only the accounts are made up. Runs with
///         `RPC_8453`. The deploy itself calls no stock token, so forge can run it.
contract DeployMainnetForkTest is LaunchFixture {
    address internal constant FACTORY_130 = 0xa6B71E26C5e0845f74c812102Ca7114b6a896AB2;
    address internal constant FACTORY_141 = 0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67;
    address internal constant FACTORY_150 = 0x14F2982D601c9458F93bd70B218933A6f8165e7b;
    bool internal enabled;

    function setUp() public override {
        string memory rpc = vm.envOr("RPC_8453", string(""));
        enabled = bytes(rpc).length != 0;
        if (!enabled) return;
        // Made outside the fork: with its constructor data it is larger than a block of some nodes.
        script = new DeployMainnetHarness();
        vm.makePersistent(address(script));
        uint256 blk = vm.envOr("FORK_BLOCK_8453", uint256(0));
        if (blk == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, blk);

        string memory chain = vm.readFile("config/chain.8453.json");
        string memory config = vm.readFile("config/assets.8453.json");
        _accounts();
        input.usdg = _pinned(chain, ".usdg");
        input.permit2 = _pinned(chain, ".permit2");
        input.oracleRegistry = _pinned(chain, ".oracleRegistry");
        input.b20Factory = vm.parseJsonAddress(chain, ".b20Factory");
        input.stockToken = _pinned(chain, ".stockToken");
        string[] memory tickers = vm.parseJsonStringArray(config, ".tickers");
        for (uint256 k; k < tickers.length; ++k) {
            string memory key = string.concat(".assets.", tickers[k]);
            input.assets
                .push(
                    LaunchInput.Asset({
                        ticker: tickers[k],
                        token: vm.parseJsonAddress(config, string.concat(key, ".token")),
                        clFeed: vm.parseJsonAddress(config, string.concat(key, ".clFeed")),
                        tickPrice8: vm.parseJsonUint(config, string.concat(".tickPrice8.", tickers[k]))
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

    /// @dev The owner multisig is of version 1.5.0, the guardian of 1.4.1, the treasury of 1.3.0.
    function _safe(string memory role, bytes memory setup_) internal override returns (address) {
        bytes32 r = keccak256(bytes(role));
        (address factory, address implementation) = r == keccak256("owner")
            ? (FACTORY_150, SAFE_L2_150)
            : r == keccak256("guardian") ? (FACTORY_141, SAFE_L2_141) : (FACTORY_130, SAFE_L2_130);
        return ISafeFactory(factory).createProxyWithNonce(implementation, setup_, uint256(r));
    }

    modifier onlyFork() {
        vm.skip(!enabled, "RPC_8453 is not set");
        _;
    }

    /// @dev A Safe whose maker gave it a module in its setup: owners, threshold and nonce look right.
    function test_aRealSafeWithAModuleIsRefused() public onlyFork {
        LaunchInput.Multisig storage m = input.multisigs[0];
        bytes memory enable = abi.encodeCall(ISafeSetup.enableModule, (makeAddr("module")));
        address helper = address(new CallsItself());
        bytes memory setup_ = abi.encodeCall(
            ISafeSetup.setup, (m.owners, m.threshold, helper, enable, HANDLER_141, address(0), 0, payable(address(0)))
        );
        m.at = ISafeFactory(FACTORY_141).createProxyWithNonce(SAFE_L2_141, setup_, 7);
        vm.expectRevert(abi.encodeWithSelector(LaunchChecks.MultisigNotPlain.selector, "owner", "it has a module"));
        script.deploy(input, deployer);
    }

    function test_theRealChainPassesEveryRefusal() public onlyFork {
        LaunchInput.Deployed memory d = script.deploy(input, deployer);
        assertEq(abi.encode(d), abi.encode(LaunchInput.predict(deployer, stakingDeployer)));
    }
}
