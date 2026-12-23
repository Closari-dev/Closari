// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {ClsrStaking} from "../src/ClsrStaking.sol";
import {MarketFactory} from "../src/MarketFactory.sol";
import {DeployedChecks} from "./DeployedChecks.sol";
import {LaunchChecks} from "./LaunchChecks.sol";
import {LaunchInput} from "./LaunchInput.sol";
import {Script, console2} from "forge-std/Script.sol";

/// @notice Puts ClsrStaking at the address that the factory has stored since the deploy (plan L9): contract 0 of the staking
///         deployer. Run it with `bun run launch:deploy --staking` once $CLSR exists, right after the main deploy or
///         later. The account sends this one transaction and is retired.
contract DeployStaking is Script, LaunchChecks, DeployedChecks {
    error ClsrNotLaunched();
    /// @notice The factory of this manifest's deployer is not on this chain.
    error NoFactory(address factory);

    /// @dev LAUNCH_FROM_NONCE is 0, or 1 to check a contract that this account has already deployed.
    function run() external returns (address staking) {
        staking = _deploy(_readInput(), msg.sender, vm.envUint("LAUNCH_FROM_NONCE"));
        console2.log("ClsrStaking", staking);
    }

    function _deploy(LaunchInput.Input memory i, address sender, uint256 from) internal returns (address) {
        _checkChain();
        if (i.clsr.token == address(0)) revert ClsrNotLaunched();
        LaunchInput.Deployed memory d = LaunchInput.predict(i.deployer, i.stakingDeployer);
        if (d.factory.code.length == 0) revert NoFactory(d.factory);
        _checkLinks(i, d); // the factory's staking address is this account's contract 0, and its timelock is ours
        _checkRoles(i, d);
        if (from == 0) {
            if (sender != i.stakingDeployer) revert WrongSender(sender, i.stakingDeployer);
            _checkStakingDeployer(i);
            _checkClsr(i.clsr);
            vm.startBroadcast(i.stakingDeployer);
            address made = address(new ClsrStaking(i.clsr.token, d.timelock));
            vm.stopBroadcast();
            _require(made == MarketFactory(d.factory).staking(), "staking: the address in the factory");
        }
        _require(d.staking.code.length != 0, "staking: it is there");
        _require(ClsrStaking(d.staking).token() == i.clsr.token, "staking: token");
        _require(ClsrStaking(d.staking).timelock() == d.timelock, "staking: timelock");
        return d.staking;
    }
}
