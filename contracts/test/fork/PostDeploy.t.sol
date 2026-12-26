// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {DeployedChecks} from "../../script/DeployedChecks.sol";
import {LaunchInput} from "../../script/LaunchInput.sol";
import {ClsrStaking} from "../../src/ClsrStaking.sol";
import {Test} from "forge-std/Test.sol";
import {Timelock} from "solady/accounts/Timelock.sol";

/// @notice The deployed contracts against the launch manifest (M8 spec §8.4). Reads deployments/8453.json, which
///         `bun run launch:deploy` writes, and launch/input.json, which `bun run launch:input` writes. Without them, or
///         without RPC_8453, it skips with the reason, so a normal fork run stays green. `bun run launch:post-deploy` sets
///         REQUIRE_DEPLOYMENT: then a missing file is a failure. DEPLOYMENT_FILE names another record, of a local fork.
///         Runtime code is compared by `bun run launch:code`.
contract PostDeployTest is Test, DeployedChecks {
    using LaunchInput for LaunchInput.Input;

    string internal missing;
    string internal inputJson;
    string internal deployedJson;

    function setUp() public {
        string memory rpc = vm.envOr("RPC_8453", string(""));
        string memory file = vm.envOr("DEPLOYMENT_FILE", string("deployments/8453.json"));
        if (!vm.exists(file)) missing = string.concat(file, " is absent: nothing is deployed yet");
        else if (!vm.exists("launch/input.json")) missing = "launch/input.json is absent: run `bun run launch:input`";
        else if (bytes(rpc).length == 0) missing = "RPC_8453 is not set";
        if (bytes(missing).length != 0) {
            require(!vm.envOr("REQUIRE_DEPLOYMENT", false), missing);
            return;
        }
        vm.createSelectFork(rpc); // the newest block: FORK_BLOCK_8453 may lie before the deploy
        inputJson = vm.readFile("launch/input.json");
        deployedJson = vm.readFile(file);
    }

    function _read() internal view returns (LaunchInput.Input memory, LaunchInput.Deployed memory) {
        return (LaunchInput.read(inputJson), LaunchInput.readDeployed(deployedJson));
    }

    modifier onlyDeployed() {
        vm.skip(bytes(missing).length != 0, missing);
        _;
    }

    function test_chain() public onlyDeployed {
        assertEq(block.chainid, 8453);
    }

    function test_addressesFollowFromTheDeployers() public onlyDeployed {
        (LaunchInput.Input memory input, LaunchInput.Deployed memory d) = _read();
        assertEq(abi.encode(d), abi.encode(LaunchInput.predict(input.deployer, input.stakingDeployer)));
    }

    function test_links() public onlyDeployed {
        (LaunchInput.Input memory input, LaunchInput.Deployed memory d) = _read();
        _checkLinks(input, d);
    }

    /// @dev One call of StockViews.create for each stock comes after the deploy. Forge can check its results, not make it.
    function test_views() public onlyDeployed {
        (LaunchInput.Input memory input, LaunchInput.Deployed memory d) = _read();
        uint256 made;
        for (uint256 k; k < input.assets.length; ++k) {
            if (input.viewOf(d, input.assets[k].token).code.length != 0) ++made;
        }
        vm.skip(made == 0, "the stocks have no views yet: StockViews.create comes before the setup batch");
        _checkViews(input, d);
    }

    function test_roles_deployerHoldsNone() public onlyDeployed {
        (LaunchInput.Input memory input, LaunchInput.Deployed memory d) = _read();
        _checkRoles(input, d);
    }

    function test_constants() public onlyDeployed {
        (LaunchInput.Input memory input, LaunchInput.Deployed memory d) = _read();
        _checkConstants(input, d);
    }

    /// @dev 0 until the setup batch, then the launch delay, then the final one. PostConfig asks for the one of the phase.
    function test_delayIsOneOfTheThree() public onlyDeployed {
        (LaunchInput.Input memory input, LaunchInput.Deployed memory d) = _read();
        uint256 delay = Timelock(payable(d.timelock)).minDelay();
        assertTrue(delay == 0 || delay == input.launchDelay || delay == input.finalDelay, vm.toString(delay));
    }

    function test_nothingIsConfiguredBeforeTheSetup() public onlyDeployed {
        (LaunchInput.Input memory input, LaunchInput.Deployed memory d) = _read();
        bool isSetUp = Timelock(payable(d.timelock)).minDelay() != 0;
        vm.skip(isSetUp, "the setup batch has run: PostConfig checks what it set");
        _checkNotConfigured(input, d);
    }

    function test_othersCannotDepositBeforeTheSetup() public onlyDeployed {
        (, LaunchInput.Deployed memory d) = _read();
        vm.skip(
            Timelock(payable(d.timelock)).minDelay() != 0, "the setup batch has run: the owner may have opened deposits"
        );
        _checkOthersCannotDeposit(d);
    }

    function test_staking() public onlyDeployed {
        (LaunchInput.Input memory input, LaunchInput.Deployed memory d) = _read();
        if (d.staking.code.length == 0) {
            assertEq(vm.getNonce(input.stakingDeployer), 0, "the reserved address is lost");
            vm.skip(true, "staking is not live yet: its address is reserved");
        }
        assertEq(ClsrStaking(d.staking).token(), input.clsr.token);
        assertEq(ClsrStaking(d.staking).timelock(), d.timelock);
    }
}
