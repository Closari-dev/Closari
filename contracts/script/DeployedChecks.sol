// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {ExchangeCalendar} from "../src/ExchangeCalendar.sol";
import {FeeRouter} from "../src/FeeRouter.sol";
import {HousePool} from "../src/HousePool.sol";
import {LMSRMarket} from "../src/LMSRMarket.sol";
import {MarketFactory} from "../src/MarketFactory.sol";
import {SettlementOracle} from "../src/SettlementOracle.sol";
import {StockTokenAllowList} from "../src/StockTokenAllowList.sol";
import {IStockTokenAllowList} from "../src/interfaces/IStockTokenAllowList.sol";
import {Constants} from "../src/lib/Constants.sol";
import {LaunchInput} from "./LaunchInput.sol";
import {Timelock} from "solady/accounts/Timelock.sol";

/// @notice What must be true of the deployed contracts (M8 spec §8.4). DeployMainnet runs it on the simulated deploy,
///         before anything is sent, and test/fork/PostDeploy.t.sol on the chain. Runtime code is compared by
///         scripts/launch/code.ts.
abstract contract DeployedChecks {
    using LaunchInput for LaunchInput.Input;

    /// @notice `what` does not have the value that the manifest or the design gives it.
    error WrongValue(string what);

    function _require(bool ok, string memory what) internal pure {
        if (!ok) revert WrongValue(what);
    }

    /// @dev Every link between the contracts, and every other constructor value.
    function _checkLinks(LaunchInput.Input memory i, LaunchInput.Deployed memory d) internal view {
        _require(d.priorMath.code.length != 0, "PriorMath has code");
        _require(d.marketSettlement.code.length != 0, "MarketSettlement has code");
        _require(LMSRMarket(d.marketImpl).USDG() == i.usdg.at, "market implementation: USDG");
        _require(LMSRMarket(d.marketImpl).PERMIT2() == i.permit2.at, "market implementation: Permit2");

        _require(ExchangeCalendar(d.calendar).timelock() == d.timelock, "calendar: timelock");
        _require(address(ExchangeCalendar(d.calendar).factory()) == d.factory, "calendar: factory");

        StockTokenAllowList list = StockTokenAllowList(d.allowList);
        _require(list.BEACON() == i.beacon.at, "allow list: beacon");
        _require(list.PROXY_CODEHASH() == i.stockToken.codehash, "allow list: proxy code hash");
        _require(list.timelock() == d.timelock, "allow list: timelock");
        for (uint256 k; k < i.assets.length; ++k) {
            _require(list.isGenuine(i.assets[k].token), string.concat("allow list: genuine ", i.assets[k].ticker));
        }

        HousePool pool = HousePool(d.pool);
        _require(pool.USDG() == i.usdg.at, "pool: USDG");
        _require(pool.router() == d.router, "pool: router");
        _require(pool.factory() == d.factory, "pool: factory");
        _require(pool.timelock() == d.timelock, "pool: timelock");
        _require(pool.depositor() == i.depositor, "pool: depositor");

        FeeRouter router = FeeRouter(d.router);
        _require(router.USDG() == i.usdg.at, "router: USDG");
        _require(address(router.pool()) == d.pool, "router: pool");
        _require(address(router.factory()) == d.factory, "router: factory");
        _require(router.oracle() == d.oracle, "router: oracle");
        _require(router.timelock() == d.timelock, "router: timelock");
        _require(router.treasury() == i.multisig("treasury"), "router: treasury");

        SettlementOracle oracle = SettlementOracle(d.oracle);
        _require(address(oracle.factory()) == d.factory, "oracle: factory");
        _require(address(oracle.router()) == d.router, "oracle: router");
        _require(oracle.timelock() == d.timelock, "oracle: timelock");

        _checkFactory(i, d);
    }

    function _checkFactory(LaunchInput.Input memory i, LaunchInput.Deployed memory d) private view {
        MarketFactory factory = MarketFactory(d.factory);
        _require(address(factory.calendar()) == d.calendar, "factory: calendar");
        _require(address(factory.allowList()) == d.allowList, "factory: allow list");
        _require(address(factory.pool()) == d.pool, "factory: pool");
        _require(address(factory.oracle()) == d.oracle, "factory: oracle");
        _require(address(factory.router()) == d.router, "factory: router");
        _require(factory.staking() == d.staking, "factory: staking");
        _require(factory.marketImpl() == d.marketImpl, "factory: market implementation");
        _require(factory.timelock() == d.timelock, "factory: timelock");
        _require(factory.guardian() == i.multisig("guardian"), "factory: guardian");
    }

    /// @dev Only right after the deploy: the owner opens deposits to others later (settlement spec C44).
    function _checkOthersCannotDeposit(LaunchInput.Deployed memory d) internal view {
        _require(HousePool(d.pool).depositCap() == 0, "pool: deposits of others are closed at first");
    }

    /// @dev D20: no admin, the owner multisig proposes, anyone executes, the owner and the guardian cancel. The lists are
    ///      compared whole, so nobody else holds a role, a deployer least of all.
    function _checkRoles(LaunchInput.Input memory i, LaunchInput.Deployed memory d) internal view {
        Timelock timelock = Timelock(payable(d.timelock));
        address owner = i.multisig("owner");
        address guardian = i.multisig("guardian");
        _require(timelock.roleHolderCount(timelock.ADMIN_ROLE()) == 0, "timelock: no admin");
        address[] memory holders = timelock.roleHolders(timelock.PROPOSER_ROLE());
        _require(holders.length == 1 && holders[0] == owner, "timelock: proposer");
        holders = timelock.roleHolders(timelock.EXECUTOR_ROLE());
        _require(holders.length == 1 && holders[0] == timelock.OPEN_ROLE_HOLDER(), "timelock: open executor");
        holders = timelock.roleHolders(timelock.CANCELLER_ROLE());
        _require(
            holders.length == 2 && owner != guardian && timelock.hasRole(owner, 3) && timelock.hasRole(guardian, 3),
            "timelock: cancellers"
        );
        for (uint256 role; role <= timelock.MAX_ROLE(); ++role) {
            _require(!timelock.hasRole(i.deployer, role), "deployer: no role");
            _require(!timelock.hasRole(i.stakingDeployer, role), "staking deployer: no role");
        }
        bool other = _isDeployer(i, guardian) || _isDeployer(i, i.multisig("treasury")) || _isDeployer(i, i.depositor);
        _require(!other, "deployers: no other role");
    }

    function _isDeployer(LaunchInput.Input memory i, address a) private pure returns (bool) {
        return a == i.deployer || a == i.stakingDeployer;
    }

    /// @dev Constants of the code: the ones the team signed off, and the ones the design fixes. No function sets them.
    function _checkConstants(LaunchInput.Input memory i, LaunchInput.Deployed memory d) internal view {
        LaunchInput.Signed memory s = i.signed;
        FeeRouter router = FeeRouter(d.router);
        _require(router.TREASURY_BPS() == s.treasuryBps, "fee split: treasury");
        _require(router.BOUNTY_BPS() == s.bountyBps, "fee split: bounties");
        _require(router.BUILDER_BPS() == s.builderBps, "fee split: builder");
        _require(s.poolBps + s.treasuryBps + s.bountyBps + s.builderBps == 10_000, "fee split: pool");

        SettlementOracle oracle = SettlementOracle(d.oracle);
        _require(oracle.SETTLE_DELAY() == 300, "SETTLE_DELAY");
        _require(oracle.SETTLE_WINDOW() == 7_200, "SETTLE_WINDOW");
        _require(oracle.MAX_BOUNTY() == 5e6, "oracle: MAX_BOUNTY");
        _require(oracle.JUMP_FACTOR() == 2, "JUMP_FACTOR");
        _require(oracle.CL_GAS() == 200_000, "CL_GAS");

        HousePool pool = HousePool(d.pool);
        _require(pool.MAX_BUDGET_BPS_CAP() == 500, "MAX_BUDGET_BPS_CAP");
        _require(pool.MAX_RESERVED_BPS_CAP() == 5_000, "MAX_RESERVED_BPS_CAP");
        _require(pool.EXIT_FEE_BPS_CAP() == 100, "EXIT_FEE_BPS_CAP");
        _require(pool.QUEUE_MATURITY() == 24 hours, "QUEUE_MATURITY");
        _require(pool.FREEZE_BEFORE_HALT() == 1_800, "FREEZE_BEFORE_HALT");

        // Not readable on the chain: code.ts proves that the deployed code is this build's.
        _require(Constants.CL_STALE_MAX == 87_300, "CL_STALE_MAX");
        _require(Constants.MIN_TIE_BAND_BPS == 25 && Constants.MAX_TIE_BAND_BPS == 200, "tie band bounds");
        _require(Constants.MAX_BASE_FEE_BPS == 200 && Constants.MAX_RAMP_BPS == 500, "fee caps");
    }

    /// @dev Before the setup batch: no delay yet, no session around now, and none of the launch stocks set.
    function _checkNotConfigured(LaunchInput.Input memory i, LaunchInput.Deployed memory d) internal view {
        _require(Timelock(payable(d.timelock)).minDelay() == 0, "timelock: no delay before the setup");
        uint32 today = uint32(block.timestamp / 1 days);
        for (uint32 day = today - 30; day < today + 400; ++day) {
            _require(ExchangeCalendar(d.calendar).session(day).closeTs == 0, "calendar: no session before the setup");
        }
        for (uint256 k; k < i.assets.length; ++k) {
            IStockTokenAllowList.Asset memory a = StockTokenAllowList(d.allowList).asset(i.assets[k].token);
            _require(!a.listed && a.clFeed == address(0), "allow list: no stock before the setup");
        }
    }
}
