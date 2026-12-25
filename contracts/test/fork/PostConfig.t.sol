// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {LaunchChecks} from "../../script/LaunchChecks.sol";
import {ConfigChecks, LaunchConfig} from "../../script/LaunchConfig.sol";
import {LaunchInput} from "../../script/LaunchInput.sol";
import {FeeRouter} from "../../src/FeeRouter.sol";
import {HousePool} from "../../src/HousePool.sol";
import {MarketFactory} from "../../src/MarketFactory.sol";
import {IUSDG} from "../../src/interfaces/external/IUSDG.sol";
import {Test, console2} from "forge-std/Test.sol";

/// @notice The configured contracts against the launch manifest (M8 spec §8.4). `bun run launch:post-config` runs it on the
///         chain, with LAUNCH_BUDGETS (canary or launch) and LAUNCH_DELAY (launch or final), and looks for pending proposals
///         itself. LAUNCH_OTHER_DAYS are the days that may differ from the manifest's calendar. With LAUNCH_REHEARSAL, the
///         name of a file, it makes that file's calls before it checks: this is how `bun run launch:batch` tries a batch on
///         a copy of the chain before anybody signs it. Without a deployment it skips; REQUIRE_DEPLOYMENT makes that a
///         failure.
contract PostConfigTest is Test, ConfigChecks, LaunchChecks {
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
        vm.createSelectFork(rpc);
        inputJson = vm.readFile("launch/input.json");
        deployedJson = vm.readFile(file);
        string memory rehearsal = vm.envOr("LAUNCH_REHEARSAL", string(""));
        if (bytes(rehearsal).length != 0) _rehearse(vm.readFile(rehearsal));
    }

    /// @dev The calls of a multisig in one transaction, then the time that has to pass, then the calls of anybody.
    function _rehearse(string memory json) private {
        address sender = vm.parseJsonAddress(json, ".sender");
        _call(sender, vm.parseJsonAddressArray(json, ".to"), vm.parseJsonBytesArray(json, ".data"));
        vm.warp(block.timestamp + vm.parseJsonUint(json, ".wait"));
        address anybody = makeAddr("anybody");
        _call(anybody, vm.parseJsonAddressArray(json, ".laterTo"), vm.parseJsonBytesArray(json, ".laterData"));
    }

    function _call(address sender, address[] memory to, bytes[] memory data) private {
        for (uint256 k; k < to.length; ++k) {
            vm.prank(sender);
            (bool ok, bytes memory ret) = to[k].call(data[k]);
            if (!ok) {
                assembly {
                    revert(add(ret, 0x20), mload(ret))
                }
            }
        }
    }

    function _read() private view returns (LaunchInput.Input memory, LaunchInput.Deployed memory) {
        return (LaunchInput.read(inputJson), LaunchInput.readDeployed(deployedJson));
    }

    modifier onlyDeployed() {
        vm.skip(bytes(missing).length != 0, missing);
        _;
    }

    function test_everyValueIsTheManifests() public onlyDeployed {
        (LaunchInput.Input memory input, LaunchInput.Deployed memory d) = _read();
        string memory budgets = vm.envOr("LAUNCH_BUDGETS", string("canary"));
        LaunchConfig.Config memory c = LaunchConfig.read(inputJson, budgets);
        if (bytes(vm.envOr("LAUNCH_OTHER_DAYS", string(""))).length != 0) {
            c.otherDays = vm.envUint("LAUNCH_OTHER_DAYS", ",");
        }
        _checkConfig(input, c, d, _knownViews(input, d));
    }

    function test_theDelayIsThatOfThePhase() public onlyDeployed {
        (LaunchInput.Input memory input, LaunchInput.Deployed memory d) = _read();
        bool isFinal = keccak256(bytes(vm.envOr("LAUNCH_DELAY", string("launch")))) == keccak256("final");
        _checkDelay(d, isFinal ? input.finalDelay : input.launchDelay);
    }

    /// @dev The setup changes nothing that the deploy has fixed.
    function test_theDeployIsAsItWas() public onlyDeployed {
        (LaunchInput.Input memory input, LaunchInput.Deployed memory d) = _read();
        _checkLinks(input, d);
        _checkRoles(input, d);
        _checkConstants(input, d);
    }

    /// @dev Nobody has given a multisig a module, a guard, another owner or another threshold.
    function test_theMultisigsAreAsTheManifestSays() public onlyDeployed {
        (LaunchInput.Input memory input,) = _read();
        _checkSafes(input);
    }

    /// @dev No judgement: the pool may be funded before or after this runs. `launch:check --live` compares the amount.
    ///      Money that is in the balance and not in the free cash, with no market open, was sent the wrong way.
    function test_showsThePool() public onlyDeployed {
        (LaunchInput.Input memory input, LaunchInput.Deployed memory d) = _read();
        HousePool pool = HousePool(d.pool);
        console2.log("pool: free cash, USDC base units:", pool.freeCash());
        console2.log("pool: its USDC balance          :", IUSDG(input.usdg.at).balanceOf(d.pool));
        console2.log("pool: shares of the depositor   :", pool.balanceOf(pool.depositor()));
        console2.log("pool: its only depositor        :", pool.depositor());
        console2.log("bounty fund, USDC base units    :", FeeRouter(d.router).bountyFund());
        console2.log("listing is paused               :", MarketFactory(d.factory).listingPaused());
    }

    /// @dev The views of every stock that the repository knows, whether they exist or not.
    function _knownViews(LaunchInput.Input memory input, LaunchInput.Deployed memory d)
        private
        view
        returns (address[] memory views)
    {
        string memory json = vm.readFile("config/assets.8453.json");
        string[] memory tickers = vm.parseJsonKeys(json, ".assets"); // the launch's and the later ones
        views = new address[](tickers.length);
        for (uint256 k; k < tickers.length; ++k) {
            address token = vm.parseJsonAddress(json, string.concat(".assets.", tickers[k], ".token"));
            views[k] = input.viewOf(d, token);
        }
    }
}
