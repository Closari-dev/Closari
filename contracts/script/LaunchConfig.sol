// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {ClsrStaking} from "../src/ClsrStaking.sol";
import {ExchangeCalendar} from "../src/ExchangeCalendar.sol";
import {HousePool} from "../src/HousePool.sol";
import {MarketFactory} from "../src/MarketFactory.sol";
import {SettlementOracle} from "../src/SettlementOracle.sol";
import {StockTokenAllowList} from "../src/StockTokenAllowList.sol";
import {IExchangeCalendar} from "../src/interfaces/IExchangeCalendar.sol";
import {IStockTokenAllowList} from "../src/interfaces/IStockTokenAllowList.sol";
import {DeployedChecks} from "./DeployedChecks.sol";
import {LaunchInput} from "./LaunchInput.sol";
import {Vm} from "forge-std/Vm.sol";
import {Timelock} from "solady/accounts/Timelock.sol";

/// @notice The values that the setup batch gives the contracts, as launch/input.json has them from the manifest.
library LaunchConfig {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    struct Config {
        uint256[] dayIds;
        uint256[] openTs;
        uint256[] closeTs;
        int256[] strikeBps;
        int256[] edgeBps;
        uint256 baseFeeBps;
        uint256 rampMaxBps;
        uint256 closeBounty;
        uint256 batchBounty;
        uint256 listingBounty;
        uint256[] tiers; // empty while staking is not live
        uint256 maxBudgetBps;
        uint256 maxReservedBps;
        uint256 exitFeeBps;
        // By asset, in the order of Input.assets.
        uint256[] tieBandBps;
        uint256[] volBps;
        uint256[] budgets;
        // Days that may have other times: those with markets, which nobody can change, and those that a correction names.
        uint256[] otherDays;
    }

    /// @param budgets "canary" for the launch day's, "launch" for the ones after it.
    function read(string memory json, string memory budgets) internal pure returns (Config memory c) {
        c.dayIds = vm.parseJsonUintArray(json, ".config.dayIds");
        c.openTs = vm.parseJsonUintArray(json, ".config.openTs");
        c.closeTs = vm.parseJsonUintArray(json, ".config.closeTs");
        c.strikeBps = vm.parseJsonIntArray(json, ".config.strikeBps");
        c.edgeBps = vm.parseJsonIntArray(json, ".config.edgeBps");
        c.baseFeeBps = vm.parseJsonUint(json, ".config.baseFeeBps");
        c.rampMaxBps = vm.parseJsonUint(json, ".config.rampMaxBps");
        c.closeBounty = vm.parseJsonUint(json, ".config.closeBounty");
        c.batchBounty = vm.parseJsonUint(json, ".config.batchBounty");
        c.listingBounty = vm.parseJsonUint(json, ".config.listingBounty");
        c.tiers = vm.parseJsonUintArray(json, ".config.tiers");
        c.maxBudgetBps = vm.parseJsonUint(json, ".config.maxBudgetBps");
        c.maxReservedBps = vm.parseJsonUint(json, ".config.maxReservedBps");
        c.exitFeeBps = vm.parseJsonUint(json, ".config.exitFeeBps");
        c.tieBandBps = vm.parseJsonUintArray(json, ".config.tieBandBps");
        c.volBps = vm.parseJsonUintArray(json, ".config.volBps");
        c.budgets = vm.parseJsonUintArray(json, string.concat(".config.budgets.", budgets));
    }
}

/// @notice Every configured value equals the manifest (M8 spec §8.4, second list). test/fork/PostConfig.t.sol runs it on the
///         chain; whether a proposal is pending, scripts/launch/post-config.ts reads from the timelock's events.
abstract contract ConfigChecks is DeployedChecks {
    using LaunchInput for LaunchInput.Input;

    Vm private constant vm_ = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    /// @param others Views that must not be listed unless the manifest has their stock.
    function _checkConfig(
        LaunchInput.Input memory i,
        LaunchConfig.Config memory c,
        LaunchInput.Deployed memory d,
        address[] memory others
    ) internal view {
        _checkSessions(c, ExchangeCalendar(d.calendar));
        _checkViews(i, d);
        _checkAssets(i, c, d, others);
        _checkFactory(c, MarketFactory(d.factory));

        (uint96 close, uint96 batch) = SettlementOracle(d.oracle).bounties();
        _require(close == c.closeBounty, "bounties: close");
        _require(batch == c.batchBounty, "bounties: batch");

        (uint16 budget, uint16 reserved, uint16 exitFee) = HousePool(d.pool).limits();
        _require(budget == c.maxBudgetBps, "pool limits: one market");
        _require(reserved == c.maxReservedBps, "pool limits: all open ones");
        _require(exitFee == c.exitFeeBps, "pool limits: exit fee");

        if (c.tiers.length != 0) {
            uint256[3] memory tiers = ClsrStaking(d.staking).tiers();
            for (uint256 k; k < 3; ++k) {
                _require(tiers[k] == c.tiers[k], "staking tiers");
            }
        }
    }

    /// @dev Every day from ten before the first one to ten after the last one: the manifest's, and no other.
    function _checkSessions(LaunchConfig.Config memory c, ExchangeCalendar calendar) private view {
        _require(c.dayIds.length != 0, "calendar: the manifest has days");
        uint256 next;
        for (uint256 day = c.dayIds[0] - 10; day < c.dayIds[c.dayIds.length - 1] + 10; ++day) {
            IExchangeCalendar.Session memory s = calendar.session(uint32(day));
            bool ok;
            if (next < c.dayIds.length && c.dayIds[next] == day) {
                ok = s.openTs == c.openTs[next] && s.closeTs == c.closeTs[next];
                ++next;
            } else {
                ok = s.closeTs == 0;
            }
            for (uint256 k; k < c.otherDays.length; ++k) {
                if (c.otherDays[k] == day) ok = true;
            }
            _require(ok, string.concat("calendar: day ", vm_.toString(day)));
        }
        _require(next == c.dayIds.length, "calendar: the manifest's days rise");
    }

    function _checkAssets(
        LaunchInput.Input memory i,
        LaunchConfig.Config memory c,
        LaunchInput.Deployed memory d,
        address[] memory others
    ) private view {
        StockTokenAllowList list = StockTokenAllowList(d.allowList);
        for (uint256 k; k < i.assets.length; ++k) {
            LaunchInput.Asset memory want = i.assets[k];
            IStockTokenAllowList.Asset memory a = list.asset(i.viewOf(d, want.token));
            _require(a.listed, string.concat(want.ticker, ": listed"));
            _require(a.clFeed == want.clFeed, string.concat(want.ticker, ": feed"));
            _require(a.tickPrice8 == want.tickPrice8, string.concat(want.ticker, ": tick"));
            _require(a.tieBandBps == c.tieBandBps[k], string.concat(want.ticker, ": tie band"));
            _require(a.volBps == c.volBps[k], string.concat(want.ticker, ": volatility"));
            _require(a.budgetAbove == c.budgets[k], string.concat(want.ticker, ": budget of ABOVE"));
            _require(a.budgetRange == c.budgets[k], string.concat(want.ticker, ": budget of RANGE"));
        }
        for (uint256 k; k < others.length; ++k) {
            bool ours;
            for (uint256 j; j < i.assets.length; ++j) {
                if (i.viewOf(d, i.assets[j].token) == others[k]) ours = true;
            }
            _require(ours || !list.asset(others[k]).listed, string.concat("not listed: ", vm_.toString(others[k])));
        }
    }

    function _checkFactory(LaunchConfig.Config memory c, MarketFactory factory) private view {
        (int16[] memory strikes, int16[] memory edges) = factory.template();
        _require(_equal(strikes, c.strikeBps), "template: strikes");
        _require(_equal(edges, c.edgeBps), "template: edges");
        (uint16 base, uint16 ramp) = factory.fees();
        _require(base == c.baseFeeBps, "fees: base");
        _require(ramp == c.rampMaxBps, "fees: ramp");
        _require(factory.listingBounty() == c.listingBounty, "bounties: listing");
    }

    function _equal(int16[] memory a, int256[] memory b) private pure returns (bool) {
        if (a.length != b.length) return false;
        for (uint256 k; k < a.length; ++k) {
            if (a[k] != b[k]) return false;
        }
        return true;
    }

    /// @dev The delay of the phase, and never none.
    function _checkDelay(LaunchInput.Deployed memory d, uint256 expected) internal view {
        uint256 delay = Timelock(payable(d.timelock)).minDelay();
        _require(delay != 0, "timelock: a delay after the setup");
        _require(delay == expected, "timelock: the delay of this phase");
    }
}
