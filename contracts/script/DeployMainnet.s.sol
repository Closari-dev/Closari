// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {ExchangeCalendar} from "../src/ExchangeCalendar.sol";
import {FeeRouter} from "../src/FeeRouter.sol";
import {HousePool} from "../src/HousePool.sol";
import {LMSRMarket} from "../src/LMSRMarket.sol";
import {MarketFactory} from "../src/MarketFactory.sol";
import {SettlementOracle} from "../src/SettlementOracle.sol";
import {StockTokenAllowList} from "../src/StockTokenAllowList.sol";
import {StockViews} from "../src/base/StockViews.sol";
import {IB20Factory, IOracleRegistry} from "../src/interfaces/external/IB20.sol";
import {MarketSettlement} from "../src/lib/MarketSettlement.sol";
import {PriorMath} from "../src/lib/PriorMath.sol";
import {DeployedChecks} from "./DeployedChecks.sol";
import {LaunchChecks} from "./LaunchChecks.sol";
import {LaunchInput} from "./LaunchInput.sol";
import {Script, console2} from "forge-std/Script.sol";
import {Timelock} from "solady/accounts/Timelock.sol";

/// @notice The mainnet deploy (M8 spec §8.2): twelve transactions of a fresh account, at nonces 0 to 11, so every address
///         is known before the opening one. The stocks' views are not among them: StockViews.create asks Base's B20
///         factory, which forge cannot run, so a tool sends those calls afterwards. Start it with `bun run launch:deploy`, which checks the manifest, writes
///         launch/input.json and passes the libraries' addresses. The deployer sets no parameter and holds no role.
///         $CLSR is not deployed here, and ClsrStaking comes from another account (DeployStaking).
contract DeployMainnet is Script, LaunchChecks, DeployedChecks {
    using LaunchInput for LaunchInput.Input;

    /// @notice The script was built without `--libraries`, or with other addresses than nonces 0 and 1 give.
    error LibrariesNotLinked(address priorMath, address marketSettlement);
    error WrongAddress(string what, address got, address predicted);
    /// @notice The deployer's nonce says that this was sent, and its result is not there: the transaction failed, or it was
    ///         another one. The addresses cannot be reached any more, so the deploy needs a new deployer.
    error StepMissing(string what, address at);

    /// @dev The number of transactions.
    uint256 internal constant STEPS = 12;

    /// @dev LAUNCH_FROM_NONCE is 0, or the number of transactions that a deploy which was cut off has sent. Everything is
    ///      read from the chain and checked again; no saved transaction is ever used.
    function run() external returns (LaunchInput.Deployed memory d) {
        d = _deploy(_readInput(), msg.sender, vm.envUint("LAUNCH_FROM_NONCE"));
        _log(d);
    }

    function _deploy(LaunchInput.Input memory i, address sender, uint256 from)
        internal
        returns (LaunchInput.Deployed memory d)
    {
        _checkChain();
        d = LaunchInput.predict(i.deployer, i.stakingDeployer);
        _checkSent(d, from);
        if (from < STEPS) _checkAndSend(i, d, sender, from);
        _checkLinks(i, d);
        _checkRoles(i, d);
        _checkConstants(i, d);
        if (from < STEPS) _checkNotConfigured(i, d);
        if (from < STEPS) _checkOthersCannotDeposit(d);
    }

    function _checkAndSend(LaunchInput.Input memory i, LaunchInput.Deployed memory d, address sender, uint256 from)
        private
    {
        _checkDeployer(i, sender, from);
        _checkStakingDeployer(i);
        _checkDelays(i);
        _checkMultisigs(i);
        _checkOutsideCode(i);
        _checkFeeds(i);
        if (i.clsr.token != address(0)) _checkClsr(i.clsr);
        (address priorMath, address marketSettlement) = _linkedLibraries();
        if (priorMath != d.priorMath || marketSettlement != d.marketSettlement) {
            revert LibrariesNotLinked(priorMath, marketSettlement);
        }

        vm.startBroadcast(i.deployer);
        _send(i, d, from);
        vm.stopBroadcast();
    }

    /// @dev The steps before `from` have left what they had to. What it is, the checks afterwards say, and
    ///      scripts/launch/code.ts compares its code before this script starts.
    function _checkSent(LaunchInput.Deployed memory d, uint256 from) private view {
        if (from > 0) _isThere("PriorMath", d.priorMath);
        if (from > 1) _isThere("MarketSettlement", d.marketSettlement);
        if (from > 2) _isThere("LMSRMarket", d.marketImpl);
        if (from > 3) _isThere("Timelock", d.timelock);
        // A timelock that was never initialised answers with the largest number.
        if (from > 4 && Timelock(payable(d.timelock)).minDelay() == type(uint256).max) {
            revert StepMissing("Timelock.initialize", d.timelock);
        }
        if (from > 5) _isThere("ExchangeCalendar", d.calendar);
        if (from > 6) _isThere("StockViews", d.stockViews);
        if (from > 7) _isThere("StockTokenAllowList", d.allowList);
        if (from > 8) _isThere("HousePool", d.pool);
        if (from > 9) _isThere("FeeRouter", d.router);
        if (from > 10) _isThere("SettlementOracle", d.oracle);
        if (from > 11) _isThere("MarketFactory", d.factory);
    }

    function _isThere(string memory what, address at) private view {
        if (at.code.length == 0) revert StepMissing(what, at);
    }

    /// @dev The addresses that the market and the factory in this build call. A test, which forge links by itself, replaces
    ///      this one function.
    function _linkedLibraries() internal view virtual returns (address priorMath, address marketSettlement) {
        return (address(PriorMath), address(MarketSettlement));
    }

    /// @dev The order is part of the design: nonce n of this account makes the address that `predict` gives. No line may
    ///      be added, removed or moved without changing `predict`, `_checkSent` and scripts/launch/predict.ts.
    function _send(LaunchInput.Input memory i, LaunchInput.Deployed memory d, uint256 from) private {
        if (from <= 0) _at("PriorMath", _create(type(PriorMath).creationCode), d.priorMath);
        if (from <= 1) _at("MarketSettlement", _create(type(MarketSettlement).creationCode), d.marketSettlement);
        if (from <= 2) _at("LMSRMarket", address(new LMSRMarket(i.usdg.at, i.permit2.at)), d.marketImpl);
        if (from <= 3) _at("Timelock", address(new Timelock()), d.timelock);
        if (from <= 4) _initialize(Timelock(payable(d.timelock)), i.multisig("owner"), i.multisig("guardian"));
        if (from <= 5) _at("ExchangeCalendar", address(new ExchangeCalendar(d.timelock, d.factory)), d.calendar);
        if (from <= 6) {
            IOracleRegistry registry = IOracleRegistry(i.oracleRegistry.at);
            _at("StockViews", address(new StockViews(IB20Factory(i.b20Factory), registry, d.timelock)), d.stockViews);
        }
        if (from <= 7) {
            bytes32 viewCode = StockViews(d.stockViews).VIEW_CODEHASH();
            address list = address(new StockTokenAllowList(d.stockViews, viewCode, d.timelock));
            _at("StockTokenAllowList", list, d.allowList);
        }
        if (from <= 8) {
            address pool = address(new HousePool(i.usdg.at, d.router, d.factory, d.timelock, i.depositor));
            _at("HousePool", pool, d.pool);
        }
        if (from <= 9) {
            address treasury = i.multisig("treasury");
            address router = address(new FeeRouter(i.usdg.at, d.pool, d.factory, d.oracle, d.timelock, treasury));
            _at("FeeRouter", router, d.router);
        }
        if (from <= 10) {
            _at("SettlementOracle", address(new SettlementOracle(d.factory, d.router, d.timelock)), d.oracle);
        }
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
        if (from <= 11) _at("MarketFactory", address(new MarketFactory(p)), d.factory);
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
        console2.log("StockViews         ", d.stockViews);
        console2.log("StockTokenAllowList", d.allowList);
        console2.log("HousePool          ", d.pool);
        console2.log("FeeRouter          ", d.router);
        console2.log("SettlementOracle   ", d.oracle);
        console2.log("MarketFactory      ", d.factory);
        console2.log("staking, reserved  ", d.staking);
    }
}
