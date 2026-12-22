// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {ExchangeCalendar} from "../src/ExchangeCalendar.sol";
import {FeeRouter} from "../src/FeeRouter.sol";
import {HousePool} from "../src/HousePool.sol";
import {LMSRMarket} from "../src/LMSRMarket.sol";
import {MarketFactory} from "../src/MarketFactory.sol";
import {SettlementOracle} from "../src/SettlementOracle.sol";
import {StockTokenAllowList} from "../src/StockTokenAllowList.sol";
import {MarketSettlement} from "../src/lib/MarketSettlement.sol";
import {PriorMath} from "../src/lib/PriorMath.sol";
import {DeployedChecks} from "./DeployedChecks.sol";
import {LaunchChecks} from "./LaunchChecks.sol";
import {LaunchInput} from "./LaunchInput.sol";
import {Script, console2} from "forge-std/Script.sol";
import {Timelock} from "solady/accounts/Timelock.sol";

/// @notice The mainnet deploy (M8 spec §8.2): eleven transactions of a fresh account, at nonces 0 to 10, so every address
///         is known before the opening one. Start it with `bun run launch:deploy`, which checks the manifest, writes
///         launch/input.json and passes the libraries' addresses. The deployer sets no parameter and holds no role.
///         $CLSR is not deployed here, and ClsrStaking comes from another account (DeployStaking).
contract DeployMainnet is Script, LaunchChecks, DeployedChecks {
    using LaunchInput for LaunchInput.Input;

    /// @notice The script was built without `--libraries`, or with other addresses than nonces 0 and 1 give.
    error LibrariesNotLinked(address priorMath, address marketSettlement);
    error WrongAddress(string what, address got, address predicted);

    function run() external returns (LaunchInput.Deployed memory d) {
        d = _deploy(_readInput(), msg.sender);
        _log(d);
    }

    function _deploy(LaunchInput.Input memory i, address sender) internal returns (LaunchInput.Deployed memory d) {
        _checkChain();
        _checkDeployer(i, sender);
        _checkStakingDeployer(i);
        _checkDelays(i);
        _checkMultisigs(i);
        _checkOutsideCode(i);
        _checkFeeds(i);
        if (i.clsr.token != address(0)) _checkClsr(i.clsr);

        d = LaunchInput.predict(i.deployer, i.stakingDeployer);
        (address priorMath, address marketSettlement) = _linkedLibraries();
        if (priorMath != d.priorMath || marketSettlement != d.marketSettlement) {
            revert LibrariesNotLinked(priorMath, marketSettlement);
        }

        vm.startBroadcast(i.deployer);
        _send(i, d);
        vm.stopBroadcast();

        _checkLinks(i, d);
        _checkRoles(i, d);
        _checkConstants(i, d);
        _checkNotConfigured(i, d);
    }

    /// @dev The addresses that the market and the factory in this build call. A test, which forge links by itself, replaces
    ///      this one function.
    function _linkedLibraries() internal view virtual returns (address priorMath, address marketSettlement) {
        return (address(PriorMath), address(MarketSettlement));
    }

    /// @dev The order is part of the design: nonce n of this account makes the address that `predict` gives. No line may
    ///      be added, removed or moved without changing `predict` here and in scripts/launch/predict.ts.
    function _send(LaunchInput.Input memory i, LaunchInput.Deployed memory d) private {
        _at("PriorMath", _create(type(PriorMath).creationCode), d.priorMath); // 0
        _at("MarketSettlement", _create(type(MarketSettlement).creationCode), d.marketSettlement); // 1
        _at("LMSRMarket", address(new LMSRMarket(i.usdg.at, i.permit2.at)), d.marketImpl); // 2
        Timelock timelock = new Timelock();
        _at("Timelock", address(timelock), d.timelock); // 3
        _initialize(timelock, i.multisig("owner"), i.multisig("guardian")); // 4
        _at("ExchangeCalendar", address(new ExchangeCalendar(d.timelock, d.factory)), d.calendar); // 5
        _at(
            "StockTokenAllowList",
            address(new StockTokenAllowList(i.beacon.at, i.stockToken.codehash, d.timelock)),
            d.allowList
        ); // 6
        _at("HousePool", address(new HousePool(i.usdg.at, d.router, d.factory, d.timelock)), d.pool); // 7
        _at(
            "FeeRouter",
            address(new FeeRouter(i.usdg.at, d.pool, d.factory, d.oracle, d.timelock, i.multisig("treasury"))),
            d.router
        ); // 8
        _at("SettlementOracle", address(new SettlementOracle(d.factory, d.router, d.timelock)), d.oracle); // 9
        MarketFactory.Params memory p = MarketFactory.Params({
            calendar: d.calendar,
            allowList: d.allowList,
            pool: d.pool,
            oracle: d.oracle,
            router: d.router,
            staking: d.staking,
            marketImpl: d.marketImpl,
            timelock: d.timelock,
            guardian: i.multisig("guardian")
        });
        _at("MarketFactory", address(new MarketFactory(p)), d.factory); // 10
    }

    /// @dev D20. There is no delay yet: the setup batch runs right after the deploy, before any outside money is in the
    ///      contracts, and its last call sets the launch delay. Solady takes its OPEN_ROLE_HOLDER as "anyone".
    function _initialize(Timelock timelock, address owner, address guardian) internal virtual {
        address[] memory proposers = new address[](1);
        proposers[0] = owner;
        address[] memory executors = new address[](1);
        executors[0] = 0x0303030303030303030303030303030303030303;
        address[] memory cancellers = new address[](2);
        (cancellers[0], cancellers[1]) = (owner, guardian);
        timelock.initialize(0, address(0), proposers, executors, cancellers);
    }

    function _create(bytes memory code) private returns (address at) {
        assembly {
            at := create(0, add(code, 0x20), mload(code))
        }
    }

    function _at(string memory what, address got, address predicted) private pure {
        if (got != predicted) revert WrongAddress(what, got, predicted);
    }

    function _log(LaunchInput.Deployed memory d) private pure {
        console2.log("PriorMath          ", d.priorMath);
        console2.log("MarketSettlement   ", d.marketSettlement);
        console2.log("LMSRMarket         ", d.marketImpl);
        console2.log("Timelock           ", d.timelock);
        console2.log("ExchangeCalendar   ", d.calendar);
        console2.log("StockTokenAllowList", d.allowList);
        console2.log("HousePool          ", d.pool);
        console2.log("FeeRouter          ", d.router);
        console2.log("SettlementOracle   ", d.oracle);
        console2.log("MarketFactory      ", d.factory);
        console2.log("staking, reserved  ", d.staking);
    }
}
