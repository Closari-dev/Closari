// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {LibString} from "solady/utils/LibString.sol";

/// @notice What the deploy scripts and their checks take from the launch manifest. Solidity never reads the manifest:
///         scripts/launch/input.ts checks it and writes these values to contracts/launch/input.json, with its sha256.
library LaunchInput {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    error UnknownRole(string role);

    /// @dev An address and the hash of the runtime code that must be there.
    struct Pinned {
        address at;
        bytes32 codehash;
    }

    struct Multisig {
        string role;
        address at;
        address[] owners;
        uint256 threshold;
    }

    struct Asset {
        string ticker;
        address token;
        address clFeed;
        uint256 tickPrice8;
    }

    /// @dev `token` is zero while $CLSR is not launched.
    struct Clsr {
        address token;
        string symbol;
        address holder;
    }

    /// @dev Constants of the code that the team signed off.
    struct Signed {
        uint256 poolBps;
        uint256 treasuryBps;
        uint256 bountyBps;
        uint256 builderBps;
    }

    /// @dev The Safe contracts of versions 1.3.0, 1.4.1 and 1.5.0 that a multisig may be made of.
    struct SafePins {
        bytes32[] proxyCode;
        Pinned[] implementations;
        Pinned[] fallbackHandlers;
    }

    struct Input {
        bytes32 manifestHash;
        address deployer;
        address stakingDeployer;
        address depositor; // deposits into the pool without a limit, and before anybody else
        Multisig[] multisigs;
        uint256 launchDelay;
        uint256 finalDelay;
        Clsr clsr;
        Pinned usdg;
        Pinned permit2;
        Pinned beacon;
        Pinned stockToken; // the NVDA token: every genuine stock token shares its proxy code
        SafePins safe;
        Asset[] assets;
        Signed signed;
    }

    /// @dev The deployed contracts in the order of their nonces. The staking contract comes from another account.
    struct Deployed {
        address priorMath;
        address marketSettlement;
        address marketImpl;
        address timelock;
        address calendar;
        address allowList;
        address pool;
        address router;
        address oracle;
        address factory;
        address staking;
    }

    // ------------------------------------------------------------------ input.json

    function read(string memory json) internal pure returns (Input memory i) {
        i.manifestHash = vm.parseJsonBytes32(json, ".manifestHash");
        i.deployer = vm.parseJsonAddress(json, ".deployer");
        i.stakingDeployer = vm.parseJsonAddress(json, ".stakingDeployer");
        i.depositor = vm.parseJsonAddress(json, ".depositor");
        i.launchDelay = vm.parseJsonUint(json, ".timelock.launchDelaySeconds");
        i.finalDelay = vm.parseJsonUint(json, ".timelock.delaySeconds");
        i.clsr = Clsr({
            token: vm.parseJsonAddress(json, ".clsr.token"),
            symbol: vm.parseJsonString(json, ".clsr.symbol"),
            holder: vm.parseJsonAddress(json, ".clsr.holder")
        });
        i.usdg = _pinned(json, ".pinned.usdg");
        i.permit2 = _pinned(json, ".pinned.permit2");
        i.beacon = _pinned(json, ".pinned.beacon");
        i.stockToken = _pinned(json, ".pinned.stockToken");
        i.safe = SafePins({
            proxyCode: vm.parseJsonBytes32Array(json, ".pinned.safe.proxyCodeHashes"),
            implementations: pinnedList(json, ".pinned.safe.implementations"),
            fallbackHandlers: pinnedList(json, ".pinned.safe.fallbackHandlers")
        });
        i.multisigs = _multisigs(json);
        i.assets = _assets(json);
        i.signed = Signed({
            poolBps: vm.parseJsonUint(json, ".signed.poolBps"),
            treasuryBps: vm.parseJsonUint(json, ".signed.treasuryBps"),
            bountyBps: vm.parseJsonUint(json, ".signed.bountyBps"),
            builderBps: vm.parseJsonUint(json, ".signed.builderBps")
        });
    }

    function _pinned(string memory json, string memory key) private pure returns (Pinned memory) {
        return Pinned({
            at: vm.parseJsonAddress(json, string.concat(key, ".address")),
            codehash: vm.parseJsonBytes32(json, string.concat(key, ".codeHash"))
        });
    }

    function pinnedList(string memory json, string memory key) internal pure returns (Pinned[] memory list) {
        address[] memory at = vm.parseJsonAddressArray(json, string.concat(key, ".addresses"));
        bytes32[] memory codehash = vm.parseJsonBytes32Array(json, string.concat(key, ".codeHashes"));
        list = new Pinned[](at.length);
        for (uint256 k; k < at.length; ++k) {
            list[k] = Pinned(at[k], codehash[k]);
        }
    }

    function _multisigs(string memory json) private pure returns (Multisig[] memory list) {
        string[] memory roles = vm.parseJsonStringArray(json, ".multisigRoles");
        list = new Multisig[](roles.length);
        for (uint256 k; k < roles.length; ++k) {
            string memory key = string.concat(".multisigs.", roles[k]);
            list[k] = Multisig({
                role: roles[k],
                at: vm.parseJsonAddress(json, string.concat(key, ".address")),
                owners: vm.parseJsonAddressArray(json, string.concat(key, ".owners")),
                threshold: vm.parseJsonUint(json, string.concat(key, ".threshold"))
            });
        }
    }

    /// @dev One list per field, because a ticker may hold a dot, which a JSON path reads as a step.
    function _assets(string memory json) private pure returns (Asset[] memory list) {
        string[] memory tickers = vm.parseJsonStringArray(json, ".assets.tickers");
        address[] memory tokens = vm.parseJsonAddressArray(json, ".assets.tokens");
        address[] memory feeds = vm.parseJsonAddressArray(json, ".assets.clFeeds");
        uint256[] memory ticks = vm.parseJsonUintArray(json, ".assets.tickPrice8");
        list = new Asset[](tickers.length);
        for (uint256 k; k < tickers.length; ++k) {
            list[k] = Asset({ticker: tickers[k], token: tokens[k], clFeed: feeds[k], tickPrice8: ticks[k]});
        }
    }

    function multisig(Input memory i, string memory role) internal pure returns (address) {
        for (uint256 k; k < i.multisigs.length; ++k) {
            if (LibString.eq(i.multisigs[k].role, role)) return i.multisigs[k].at;
        }
        revert UnknownRole(role);
    }

    // ------------------------------------------------------------------ addresses

    /// @notice Every address follows from the two deployers. scripts/launch/predict.ts says the same.
    function predict(address deployer, address stakingDeployer) internal pure returns (Deployed memory d) {
        d.priorMath = vm.computeCreateAddress(deployer, 0);
        d.marketSettlement = vm.computeCreateAddress(deployer, 1);
        d.marketImpl = vm.computeCreateAddress(deployer, 2);
        d.timelock = vm.computeCreateAddress(deployer, 3);
        // nonce 4 is the call Timelock.initialize
        d.calendar = vm.computeCreateAddress(deployer, 5);
        d.allowList = vm.computeCreateAddress(deployer, 6);
        d.pool = vm.computeCreateAddress(deployer, 7);
        d.router = vm.computeCreateAddress(deployer, 8);
        d.oracle = vm.computeCreateAddress(deployer, 9);
        d.factory = vm.computeCreateAddress(deployer, 10);
        d.staking = vm.computeCreateAddress(stakingDeployer, 0);
    }

    /// @notice The addresses that scripts/launch/deploy.ts recorded after the broadcast.
    function readDeployed(string memory json) internal pure returns (Deployed memory d) {
        d.priorMath = vm.parseJsonAddress(json, ".addresses.priorMath");
        d.marketSettlement = vm.parseJsonAddress(json, ".addresses.marketSettlement");
        d.marketImpl = vm.parseJsonAddress(json, ".addresses.marketImpl");
        d.timelock = vm.parseJsonAddress(json, ".addresses.timelock");
        d.calendar = vm.parseJsonAddress(json, ".addresses.calendar");
        d.allowList = vm.parseJsonAddress(json, ".addresses.allowList");
        d.pool = vm.parseJsonAddress(json, ".addresses.pool");
        d.router = vm.parseJsonAddress(json, ".addresses.router");
        d.oracle = vm.parseJsonAddress(json, ".addresses.oracle");
        d.factory = vm.parseJsonAddress(json, ".addresses.factory");
        d.staking = vm.parseJsonAddress(json, ".addresses.staking");
    }
}
