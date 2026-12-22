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

    function run() external returns (address staking) {
        staking = _deploy(_readInput(), msg.sender);
        console2.log("ClsrStaking", staking);
    }

    function _deploy(LaunchInput.Input memory i, address sender) internal returns (address) {
        _checkChain();
        if (i.clsr.token == address(0)) revert ClsrNotLaunched();
        if (sender != i.stakingDeployer) revert WrongSender(sender, i.stakingDeployer);
        _checkStakingDeployer(i);
        LaunchInput.Deployed memory d = LaunchInput.predict(i.deployer, i.stakingDeployer);
        if (d.factory.code.length == 0) revert NoFactory(d.factory);
        _checkLinks(i, d); // the factory's staking address is this account's contract 0, and its timelock is ours
        _checkRoles(i, d);
        _checkClsr(i.clsr);

        vm.startBroadcast(i.stakingDeployer);
        ClsrStaking staking = new ClsrStaking(i.clsr.token, d.timelock);
        vm.stopBroadcast();

        _require(address(staking) == MarketFactory(d.factory).staking(), "staking: the address in the factory");
        _require(staking.token() == i.clsr.token, "staking: token");
        _require(staking.timelock() == d.timelock, "staking: timelock");
        return address(staking);
    }
}
