// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {LaunchInput} from "./LaunchInput.sol";
import {AggregatorV3Interface} from "@chainlink/AggregatorV3Interface.sol";
import {CommonBase} from "forge-std/Base.sol";
import {ERC20} from "solady/tokens/ERC20.sol";
import {LibBytes} from "solady/utils/LibBytes.sol";
import {LibString} from "solady/utils/LibString.sol";

interface ISafe {
    function getOwners() external view returns (address[] memory);
    function getThreshold() external view returns (uint256);
    function nonce() external view returns (uint256);
    function getModulesPaginated(address start, uint256 pageSize)
        external
        view
        returns (address[] memory modules, address next);
}

interface IFeedProxy is AggregatorV3Interface {
    function phaseId() external view returns (uint16);
    function aggregator() external view returns (address);
    function phaseAggregators(uint16 phaseId) external view returns (address);
    function accessController() external view returns (address);
}

/// @notice What a mainnet deploy refuses (M8 spec §8.2). All of it is read before the opening transaction.
abstract contract LaunchChecks is CommonBase {
    using LaunchInput for LaunchInput.Input;

    error WrongChain(uint256 chainId);
    /// @notice contracts/launch/input.json was written from another manifest, or from an older state of this one.
    error StaleInput(bytes32 inputHash, bytes32 manifestHash);
    error WrongSender(address sender, address expected);
    /// @notice Every address depends on the deployer's nonce: it must be 0, or the step at which a deploy goes on.
    error DeployerUsed(address deployer, uint256 nonce);
    /// @notice The factory stores the address of this account's contract at nonce 0 for good (plan L9).
    error StakingDeployerUsed(address stakingDeployer, uint256 nonce);
    error DelayOutsideRules(string which, uint256 delay);
    error MultisigWithoutCode(string role, address at);
    /// @notice It is not a Safe of a known version as its signers expect it: something else could act for it.
    error MultisigNotPlain(string role, string reason);
    error MultisigUsed(string role, uint256 nonce);
    error MultisigOwnersDiffer(string role);
    error MultisigThresholdDiffers(string role, uint256 threshold);
    error SharedSigner(address signer);
    /// @notice The pool takes deposits from this account alone, for good: it has to be one of the multisigs checked here.
    error DepositorNotChecked(address depositor);
    error UnexpectedCode(string what, address at, bytes32 codehash);
    error BadFeed(string ticker, string reason);
    error BadClsr(string reason);

    uint256 internal constant CHAIN_ID = 8453; // Base
    uint256 internal constant MIN_LAUNCH_DELAY = 1 hours;
    uint256 internal constant MIN_FINAL_DELAY = 48 hours;
    uint256 internal constant MAX_FINAL_DELAY = 30 days;
    /// @dev MarketFactory's scale guard, in ticks.
    int256 internal constant REF_MIN_TICKS = 20;
    int256 internal constant REF_MAX_TICKS = 1_000_000;
    /// @dev Where a Safe keeps its two guards and its fallback handler. Its implementation is in slot 0.
    bytes32 internal constant GUARD_SLOT = keccak256("guard_manager.guard.address");
    bytes32 internal constant MODULE_GUARD_SLOT = keccak256("module_manager.module_guard.address");
    bytes32 internal constant HANDLER_SLOT = keccak256("fallback_manager.handler.address");

    /// @dev The command that starts the script gives the hash of the manifest as it is now.
    function _readInput() internal view returns (LaunchInput.Input memory i) {
        i = LaunchInput.read(vm.readFile(string.concat(vm.projectRoot(), "/launch/input.json")));
        _checkHash(i, vm.envBytes32("LAUNCH_MANIFEST_HASH"));
    }

    function _checkHash(LaunchInput.Input memory i, bytes32 manifestHash) internal pure {
        if (i.manifestHash != manifestHash) revert StaleInput(i.manifestHash, manifestHash);
    }

    function _checkChain() internal view {
        if (block.chainid != CHAIN_ID) revert WrongChain(block.chainid);
    }

    /// @dev `from` is the number of transactions that this deploy has already sent.
    function _checkDeployer(LaunchInput.Input memory i, address sender, uint256 from) internal view {
        if (sender != i.deployer) revert WrongSender(sender, i.deployer);
        uint256 n = vm.getNonce(i.deployer);
        if (n != from) revert DeployerUsed(i.deployer, n);
    }

    function _checkStakingDeployer(LaunchInput.Input memory i) internal view {
        uint256 n = vm.getNonce(i.stakingDeployer);
        if (n != 0) revert StakingDeployerUsed(i.stakingDeployer, n);
    }

    function _checkDelays(LaunchInput.Input memory i) internal pure {
        if (i.launchDelay < MIN_LAUNCH_DELAY || i.launchDelay > MIN_FINAL_DELAY) {
            revert DelayOutsideRules("launchDelaySeconds", i.launchDelay);
        }
        if (i.finalDelay < MIN_FINAL_DELAY || i.finalDelay > MAX_FINAL_DELAY) {
            revert DelayOutsideRules("delaySeconds", i.finalDelay);
        }
    }

    // ------------------------------------------------------------------ multisigs

    /// @dev D23: before the deploy no multisig has sent anything.
    function _checkMultisigs(LaunchInput.Input memory i) internal view {
        _checkSafes(i);
        for (uint256 k; k < i.multisigs.length; ++k) {
            uint256 used = ISafe(i.multisigs[k].at).nonce();
            if (used != 0) revert MultisigUsed(i.multisigs[k].role, used);
        }
    }

    /// @dev At any time each multisig is a plain Safe with the manifest's owners and threshold, and the owner and guardian
    ///      multisigs share no signer.
    function _checkSafes(LaunchInput.Input memory i) internal view {
        for (uint256 k; k < i.multisigs.length; ++k) {
            LaunchInput.Multisig memory m = i.multisigs[k];
            if (m.at.code.length == 0) revert MultisigWithoutCode(m.role, m.at);
            string memory fault = _safeFault(i.safe, m.at);
            if (bytes(fault).length != 0) revert MultisigNotPlain(m.role, fault);
            if (!_sameSet(ISafe(m.at).getOwners(), m.owners)) revert MultisigOwnersDiffer(m.role);
            uint256 threshold = ISafe(m.at).getThreshold();
            if (threshold != m.threshold) revert MultisigThresholdDiffers(m.role, threshold);
        }
        address[] memory owners = ISafe(i.multisig("owner")).getOwners();
        address[] memory guardians = ISafe(i.multisig("guardian")).getOwners();
        for (uint256 k; k < guardians.length; ++k) {
            if (_holds(owners, guardians[k])) revert SharedSigner(guardians[k]);
        }
        for (uint256 k; k < i.multisigs.length; ++k) {
            if (i.multisigs[k].at == i.depositor) return;
        }
        revert DepositorNotChecked(i.depositor);
    }

    /// @dev Whoever creates a Safe can give it a module, a guard or a fallback handler, and its nonce, owners and
    ///      threshold do not show it. A module acts without signatures. A handler gets every unknown call from the Safe
    ///      itself: if it were the timelock, anybody could propose through the Safe. What code that ran in the Safe's setup
    ///      may have hidden in its storage, scripts/launch/safe.ts finds in the creation transaction.
    function _safeFault(LaunchInput.SafePins memory known, address at) private view returns (string memory) {
        bool isProxy;
        for (uint256 k; k < known.proxyCode.length; ++k) {
            if (at.codehash == known.proxyCode[k]) isProxy = true;
        }
        if (!isProxy) return "its code is not that of a Safe proxy";
        if (!_isKnown(known.implementations, _slot(at, 0))) return "its implementation is not a known Safe";
        if (_slot(at, GUARD_SLOT) != address(0)) return "it has a guard";
        if (_slot(at, MODULE_GUARD_SLOT) != address(0)) return "it has a module guard";
        address handler = _slot(at, HANDLER_SLOT);
        if (handler != address(0) && !_isKnown(known.fallbackHandlers, handler)) {
            return "it has an unknown fallback handler";
        }
        (address[] memory modules,) = ISafe(at).getModulesPaginated(address(1), 1);
        if (modules.length != 0) return "it has a module";
        return "";
    }

    function _slot(address at, bytes32 slot) private view returns (address) {
        return address(uint160(uint256(vm.load(at, slot))));
    }

    function _isKnown(LaunchInput.Pinned[] memory list, address at) private view returns (bool) {
        for (uint256 k; k < list.length; ++k) {
            if (list[k].at == at && list[k].codehash == at.codehash) return true;
        }
        return false;
    }

    function _sameSet(address[] memory a, address[] memory b) internal pure returns (bool) {
        if (a.length != b.length) return false;
        for (uint256 k; k < a.length; ++k) {
            if (!_holds(b, a[k]) || !_holds(a, b[k])) return false;
        }
        return true;
    }

    function _holds(address[] memory list, address a) internal pure returns (bool) {
        for (uint256 k; k < list.length; ++k) {
            if (list[k] == a) return true;
        }
        return false;
    }

    // ------------------------------------------------------------------ outside contracts

    function _checkOutsideCode(LaunchInput.Input memory i) internal view {
        _checkCode("USDC", i.usdg.at, i.usdg.codehash);
        _checkCode("Permit2", i.permit2.at, i.permit2.codehash);
        _checkCode("oracle registry", i.oracleRegistry.at, i.oracleRegistry.codehash);
        // Every B20 token has the same one-byte stub, a stranger's as well: this only catches an address that is none.
        _checkCode("NVDA", i.stockToken.at, i.stockToken.codehash);
        for (uint256 k; k < i.assets.length; ++k) {
            _checkCode(i.assets[k].ticker, i.assets[k].token, i.stockToken.codehash);
        }
    }

    function _checkCode(string memory what, address at, bytes32 expected) internal view {
        if (at.codehash != expected) revert UnexpectedCode(what, at, at.codehash);
    }

    function _checkFeeds(LaunchInput.Input memory i) internal view {
        for (uint256 k; k < i.assets.length; ++k) {
            string memory fault = _feedFault(i.assets[k], IFeedProxy(i.assets[k].clFeed));
            if (bytes(fault).length != 0) revert BadFeed(i.assets[k].ticker, fault);
        }
    }

    /// @dev What StockTokenAllowList.setAsset asks of a feed, and D10: it names its ticker, no access controller can
    ///      close the proxy, it agrees with its aggregator, it is not that aggregator's SVR proxy (settlement spec C31), and its
    ///      answer is on the factory's price scale. packages/core/scripts/feed-check.ts makes the same checks and more.
    function _feedFault(LaunchInput.Asset memory a, IFeedProxy feed) private view returns (string memory) {
        if (address(feed).code.length == 0) return "it has no code";
        if (feed.decimals() != 8) return "it does not have 8 decimals";
        string memory name = feed.description();
        if (
            !LibString.eq(name, string.concat("Coinbase ", a.ticker))
                && !LibString.eq(name, string.concat("Coinbase ", a.ticker, " / USD"))
        ) return "its description does not name the ticker";
        if (feed.accessController() != address(0)) return "it has an access controller";
        uint16 phase = feed.phaseId();
        address aggregator = feed.aggregator();
        if (phase == 0 || aggregator.code.length == 0 || feed.phaseAggregators(phase) != aggregator) {
            return "it does not have the shape of a proxy";
        }
        if (LibBytes.contains(aggregator.code, abi.encodePacked(address(feed)))) {
            return "it is the SVR proxy of its aggregator";
        }
        (uint80 round, int256 answer,,,) = feed.latestRoundData();
        if (answer <= 0 || answer > type(int64).max) return "its answer is not a price";
        int256 tick = int256(a.tickPrice8);
        if (answer < REF_MIN_TICKS * tick || answer > REF_MAX_TICKS * tick) return "its answer is off the price scale";
        // Base's aggregators are closed to other contracts, so this reverts. That is no fault: Closari reads the proxy.
        try IFeedProxy(aggregator).latestRoundData() returns (uint80 own, int256 ownAnswer, uint256, uint256, uint80) {
            if (uint64(own) != uint64(round) || ownAnswer != answer) return "it disagrees with its aggregator";
        } catch {}
        return "";
    }

    // ------------------------------------------------------------------ $CLSR

    /// @dev Plan L2. The token comes from an outside launchpad, so its transfers are tried from an account that holds
    ///      some, on a copy of the state that is dropped afterwards. Nothing of it is ever sent.
    function _checkClsr(LaunchInput.Clsr memory c) internal {
        if (c.token.code.length == 0) revert BadClsr("it has no code");
        ERC20 token = ERC20(c.token);
        if (token.decimals() != 18) revert BadClsr("it does not have 18 decimals");
        if (token.totalSupply() == 0) revert BadClsr("it has no supply");
        if (!LibString.eq(token.symbol(), c.symbol)) revert BadClsr("its symbol is not the manifest's");
        uint256 before = vm.snapshotState();
        string memory fault = _transferFault(token, c.holder);
        vm.revertToState(before);
        if (bytes(fault).length != 0) revert BadClsr(fault);
    }

    /// @dev The two moves of ClsrStaking: a pull by another account, and a plain transfer back.
    function _transferFault(ERC20 token, address holder) private returns (string memory) {
        address staker = address(uint160(uint256(keccak256("closari.launch.transfer-check"))));
        uint256 amount = token.balanceOf(holder);
        uint256 held = token.balanceOf(staker);
        if (amount == 0) return "the manifest's holder has none";
        vm.prank(holder);
        (bool ok,) = address(token).call(abi.encodeCall(ERC20.approve, (staker, amount)));
        if (ok) {
            vm.prank(staker);
            (ok,) = address(token).call(abi.encodeCall(ERC20.transferFrom, (holder, staker, amount)));
        }
        if (!ok || token.balanceOf(staker) != held + amount || token.balanceOf(holder) != 0) {
            return "transferFrom does not deliver the exact amount";
        }
        vm.prank(staker);
        (ok,) = address(token).call(abi.encodeCall(ERC20.transfer, (holder, amount)));
        if (!ok || token.balanceOf(holder) != amount || token.balanceOf(staker) != held) {
            return "transfer does not deliver the exact amount";
        }
        return "";
    }
}
