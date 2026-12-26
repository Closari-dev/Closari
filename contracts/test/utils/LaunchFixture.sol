// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {DeployMainnet} from "../../script/DeployMainnet.s.sol";
import {LaunchInput} from "../../script/LaunchInput.sol";
import {MockB20, MockB20Factory, MockOracleRegistry} from "../mocks/MockB20.sol";
import {MockProxy} from "../mocks/MockProxy.sol";
import {MockUSDG} from "../mocks/MockUSDG.sol";
import {Test} from "forge-std/Test.sol";
import {Timelock} from "solady/accounts/Timelock.sol";

/// @dev The script as it is, but for two things that forge does otherwise in a test than in a script. It links a test's
///      libraries at addresses of its own choice, and it does not count a broadcast call in the sender's nonce.
///      scripts/test/e2e/deploy.test.ts runs the script itself, unchanged, against a node.
contract DeployMainnetHarness is DeployMainnet {
    bool internal _asBuilt;
    bool internal _callIsNotCounted;

    function deploy(LaunchInput.Input memory i, address sender) external returns (LaunchInput.Deployed memory) {
        return _deploy(i, sender, 0);
    }

    function deployFrom(LaunchInput.Input memory i, uint256 from) external returns (LaunchInput.Deployed memory) {
        return _deploy(i, i.deployer, from);
    }

    function doNotCountTheCall() external {
        _callIsNotCounted = true;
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
        if (_callIsNotCounted) return;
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

    function checkViews(LaunchInput.Input memory i, LaunchInput.Deployed memory d) external view {
        _checkViews(i, d);
    }

    function viewOf(LaunchInput.Input memory i, LaunchInput.Deployed memory d, address token)
        external
        pure
        returns (address)
    {
        return LaunchInput.viewOf(i, d, token);
    }

    function checkNotConfigured(LaunchInput.Input memory i, LaunchInput.Deployed memory d) external view {
        _checkNotConfigured(i, d);
    }
}

interface ISafeSetup {
    function setup(
        address[] calldata owners,
        uint256 threshold,
        address to,
        bytes calldata data,
        address fallbackHandler,
        address paymentToken,
        uint256 payment,
        address payable paymentReceiver
    ) external;
    function changeThreshold(uint256 threshold) external;
    function addOwnerWithThreshold(address owner, uint256 threshold) external;
    function removeOwner(address prevOwner, address owner, uint256 threshold) external;
    function swapOwner(address prevOwner, address oldOwner, address newOwner) external;
    function enableModule(address module) external;
    function setFallbackHandler(address handler) external;
}

/// @notice Base without an RPC: the outside contracts are mocks at their real addresses. The multisigs are real Safes,
///         of the recorded code of version 1.4.1 (test/fixtures/safe.runtime.json). The accounts are made up.
abstract contract LaunchFixture is Test {
    address internal constant USDG = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913; // USDC
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address internal constant REGISTRY = 0x3f3E8cf41cdd3b1D118c16471aB0113DfDDd5CaD;
    address internal constant B20_FACTORY = 0xB20f000000000000000000000000000000000000;
    address internal constant SAFE_L2_141 = 0x29fcB43b46531BcA003ddC8FCB67FFE91900C762;
    address internal constant SAFE_L2_130 = 0x3E5c63644E683549055b9Be8653de26E0B4CD36E;
    address internal constant SAFE_L2_150 = 0xEdd160fEBBD92E350D4D398fb636302fccd67C7e;
    address internal constant HANDLER_150 = 0x3EfCBb83A4A7AfcB4F68D501E2c2203a38be77f4;
    address internal constant HANDLER_141 = 0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99;
    address internal constant HANDLER_130 = 0xf48f2B2d2a534e402487b3ee7C18c33Aec0Fe5e4;
    uint256 internal constant NOW = 1_798_200_000; // 2026-12-25 12:00 UTC

    address public deployer = makeAddr("launch deployer");
    address internal stakingDeployer = makeAddr("staking deployer");
    address internal owner;
    address internal guardian;
    address internal treasury;

    DeployMainnetHarness internal script;
    LaunchInput.Input internal input;
    MockProxy[] internal feeds;

    function setUp() public virtual {
        vm.chainId(8453);
        vm.warp(NOW);
        script = new DeployMainnetHarness();

        string memory safe = vm.readFile("test/fixtures/safe.runtime.json");
        vm.etch(SAFE_L2_141, vm.parseJsonBytes(safe, ".safeL2_141"));
        vm.etch(SAFE_L2_130, vm.parseJsonBytes(safe, ".safeL2_130"));
        vm.etch(HANDLER_141, vm.parseJsonBytes(safe, ".handler141"));
        vm.etch(HANDLER_130, vm.parseJsonBytes(safe, ".handler130"));
        vm.etch(USDG, type(MockUSDG).runtimeCode);
        vm.etch(PERMIT2, vm.parseBytes(vm.trim(vm.readFile("test/fixtures/permit2.runtime.hex"))));
        vm.etch(REGISTRY, type(MockOracleRegistry).runtimeCode);
        vm.etch(B20_FACTORY, type(MockB20Factory).runtimeCode);

        _accounts();
        input.usdg = LaunchInput.Pinned(USDG, USDG.codehash);
        input.permit2 = LaunchInput.Pinned(PERMIT2, PERMIT2.codehash);
        input.oracleRegistry = LaunchInput.Pinned(REGISTRY, REGISTRY.codehash);
        input.b20Factory = B20_FACTORY;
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
        input.signed = LaunchInput.Signed(8_000, 1_000, 500, 500);
        input.clsr.symbol = "CLSR";
        string memory chain = vm.readFile("config/chain.8453.json");
        input.safe.proxyCode = vm.parseJsonBytes32Array(chain, ".safe.proxyCodeHashes");
        _pins(input.safe.implementations, chain, ".safe.implementations");
        _pins(input.safe.fallbackHandlers, chain, ".safe.fallbackHandlers");
        owner = _multisig("owner", 5, 3);
        guardian = _multisig("guardian", 4, 2);
        treasury = _multisig("treasury", 3, 2);
        input.depositor = treasury;
    }

    function _pins(LaunchInput.Pinned[] storage to, string memory json, string memory key) internal {
        LaunchInput.Pinned[] memory list = LaunchInput.pinnedList(json, key);
        for (uint256 k; k < list.length; ++k) {
            to.push(list[k]);
        }
    }

    function _multisig(string memory role, uint256 count, uint256 threshold) internal returns (address at) {
        address[] memory owners = new address[](count);
        for (uint256 k; k < count; ++k) {
            owners[k] = makeAddr(string.concat(role, " signer ", vm.toString(k)));
        }
        at = _safe(role, _setup(owners, threshold));
        input.multisigs.push(LaunchInput.Multisig(role, at, owners, threshold));
    }

    /// @dev How a wallet sets a Safe up: owners, threshold and the version's fallback handler, and nothing else.
    function _setup(address[] memory owners, uint256 threshold) internal pure returns (bytes memory) {
        return abi.encodeCall(
            ISafeSetup.setup, (owners, threshold, address(0), "", HANDLER_141, address(0), 0, payable(address(0)))
        );
    }

    /// @dev A Safe 1.4.1 at an address of its own, as the factory makes it: the proxy's code, and in slot 0 the
    ///      implementation.
    function _safe(string memory role, bytes memory setup_) internal virtual returns (address at) {
        at = makeAddr(string.concat(role, " multisig"));
        vm.etch(at, vm.parseJsonBytes(vm.readFile("test/fixtures/safe.runtime.json"), ".proxy141"));
        vm.store(at, 0, bytes32(uint256(uint160(SAFE_L2_141))));
        (bool ok,) = at.call(setup_);
        require(ok, "the Safe's setup");
    }

    /// @dev Slot 5 of a Safe counts its transactions.
    function _setSafeNonce(address at, uint256 n) internal {
        vm.store(at, bytes32(uint256(5)), bytes32(n));
    }

    function _stock(string memory ticker, int256 price8) internal {
        MockProxy feed = new MockProxy(8, string.concat("Coinbase ", ticker));
        feed.push(price8, block.timestamp);
        feeds.push(feed);
        address token = address(new MockB20(string.concat(ticker, "c"), 1e18));
        MockB20Factory(B20_FACTORY).setInitialized(token, true);
        input.assets.push(LaunchInput.Asset(ticker, token, address(feed), 50_000_000));
    }
}
