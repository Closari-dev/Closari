// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {DeployMainnet} from "../../script/DeployMainnet.s.sol";
import {LaunchInput} from "../../script/LaunchInput.sol";
import {MockBeacon} from "../mocks/MockBeacon.sol";
import {MockProxy} from "../mocks/MockProxy.sol";
import {MockSafe} from "../mocks/MockSafe.sol";
import {MockStockToken} from "../mocks/MockStockToken.sol";
import {MockUSDG} from "../mocks/MockUSDG.sol";
import {Test} from "forge-std/Test.sol";
import {Timelock} from "solady/accounts/Timelock.sol";

/// @dev The script as it is, but for two things that forge does otherwise in a test than in a script. It links a test's
///      libraries at addresses of its own choice, and it does not count a broadcast call in the sender's nonce.
///      scripts/test/e2e/deploy.test.ts runs the script itself, unchanged, against a node.
contract DeployMainnetHarness is DeployMainnet {
    bool internal _asBuilt;

    function deploy(LaunchInput.Input memory i, address sender) external returns (LaunchInput.Deployed memory) {
        return _deploy(i, sender);
    }

    function useLibrariesAsBuilt() external {
        _asBuilt = true;
    }

    function _linkedLibraries() internal view override returns (address, address) {
        if (_asBuilt) return super._linkedLibraries();
        address deployer = LaunchFixture(msg.sender).deployer();
        return (vm.computeCreateAddress(deployer, 0), vm.computeCreateAddress(deployer, 1));
    }

    function _initialize(Timelock timelock, address owner, address guardian) internal override {
        super._initialize(timelock, owner, guardian);
        address deployer = LaunchFixture(msg.sender).deployer();
        assert(vm.getNonce(deployer) == 4);
        vm.setNonce(deployer, 5);
    }

    function checkHash(LaunchInput.Input memory i, bytes32 manifestHash) external pure {
        _checkHash(i, manifestHash);
    }

    function checkLinks(LaunchInput.Input memory i, LaunchInput.Deployed memory d) external view {
        _checkLinks(i, d);
    }

    function checkRoles(LaunchInput.Input memory i, LaunchInput.Deployed memory d) external view {
        _checkRoles(i, d);
    }

    function checkConstants(LaunchInput.Input memory i, LaunchInput.Deployed memory d) external view {
        _checkConstants(i, d);
    }

    function checkNotConfigured(LaunchInput.Input memory i, LaunchInput.Deployed memory d) external view {
        _checkNotConfigured(i, d);
    }
}

/// @notice Chain 4663 without an RPC: the outside contracts are mocks at their real addresses, and the multisigs are
///         MockSafes. The accounts are made up.
abstract contract LaunchFixture is Test {
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address internal constant BEACON = 0xe10b6f6B275de231345c20D14Ab812db62151b00;
    uint256 internal constant NOW = 1_798_200_000; // 2026-12-25 12:00 UTC

    address public deployer = makeAddr("launch deployer");
    address internal stakingDeployer = makeAddr("staking deployer");
    address internal owner = makeAddr("owner multisig");
    address internal guardian = makeAddr("guardian multisig");
    address internal treasury = makeAddr("treasury multisig");

    DeployMainnetHarness internal script;
    LaunchInput.Input internal input;
    MockProxy[] internal feeds;

    function setUp() public virtual {
        vm.chainId(4663);
        vm.warp(NOW);
        script = new DeployMainnetHarness();

        vm.etch(USDG, type(MockUSDG).runtimeCode);
        vm.etch(PERMIT2, vm.parseBytes(vm.trim(vm.readFile("test/fixtures/permit2.runtime.hex"))));
        deployCodeTo("MockBeacon.sol:MockBeacon", abi.encode(makeAddr("implementation")), BEACON);

        _accounts();
        input.usdg = LaunchInput.Pinned(USDG, USDG.codehash);
        input.permit2 = LaunchInput.Pinned(PERMIT2, PERMIT2.codehash);
        input.beacon = LaunchInput.Pinned(BEACON, BEACON.codehash);
        _stock("NVDA", 18_812_000_000);
        _stock("PLTR", 19_100_000_000);
        input.stockToken = LaunchInput.Pinned(input.assets[0].token, input.assets[0].token.codehash);
    }

    /// @dev Everything in the input that is not an outside contract.
    function _accounts() internal {
        input.manifestHash = keccak256("manifest");
        input.deployer = deployer;
        input.stakingDeployer = stakingDeployer;
        input.launchDelay = 1 hours;
        input.finalDelay = 48 hours;
        input.signed = LaunchInput.Signed(8_000, 1_000, 500, 500, 600);
        input.clsr.symbol = "CLSR";
        _multisig("owner", owner, 5, 3);
        _multisig("guardian", guardian, 4, 2);
        _multisig("treasury", treasury, 3, 2);
    }

    function _multisig(string memory role, address at, uint256 count, uint256 threshold) internal {
        address[] memory owners = new address[](count);
        for (uint256 k; k < count; ++k) {
            owners[k] = makeAddr(string.concat(role, " signer ", vm.toString(k)));
        }
        vm.etch(at, type(MockSafe).runtimeCode);
        MockSafe(at).setup(owners, threshold);
        input.multisigs.push(LaunchInput.Multisig(role, at, owners, threshold));
    }

    function _stock(string memory ticker, int256 price8) internal {
        MockProxy feed = new MockProxy(8, string.concat("RH", ticker, " / USD"));
        feed.push(price8, block.timestamp);
        feeds.push(feed);
        address token = address(new MockStockToken(1e18));
        input.assets.push(LaunchInput.Asset(ticker, token, address(feed), 50_000_000));
    }
}
