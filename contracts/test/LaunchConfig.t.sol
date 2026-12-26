// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {DeployStaking} from "../script/DeployStaking.s.sol";
import {DeployedChecks} from "../script/DeployedChecks.sol";
import {ConfigChecks, LaunchConfig} from "../script/LaunchConfig.sol";
import {LaunchInput} from "../script/LaunchInput.sol";
import {ClsrStaking} from "../src/ClsrStaking.sol";
import {ClsrToken} from "../src/ClsrToken.sol";
import {ExchangeCalendar} from "../src/ExchangeCalendar.sol";
import {HousePool} from "../src/HousePool.sol";
import {MarketFactory} from "../src/MarketFactory.sol";
import {SettlementOracle} from "../src/SettlementOracle.sol";
import {StockTokenAllowList} from "../src/StockTokenAllowList.sol";
import {StockViews} from "../src/base/StockViews.sol";
import {IExchangeCalendar} from "../src/interfaces/IExchangeCalendar.sol";
import {IStockTokenAllowList} from "../src/interfaces/IStockTokenAllowList.sol";
import {MockB20, MockB20Factory} from "./mocks/MockB20.sol";
import {LaunchFixture} from "./utils/LaunchFixture.sol";
import {Timelock} from "solady/accounts/Timelock.sol";

contract ConfigChecksHarness is ConfigChecks {
    function checkConfig(
        LaunchInput.Input memory i,
        LaunchConfig.Config memory c,
        LaunchInput.Deployed memory d,
        address[] memory others
    ) external view {
        _checkConfig(i, c, d, others);
    }

    function checkDelay(LaunchInput.Deployed memory d, uint256 expected) external view {
        _checkDelay(d, expected);
    }
}

contract StakingHarness is DeployStaking {
    function deploy(LaunchInput.Input memory i) external returns (address) {
        return _deploy(i, i.stakingDeployer, 0);
    }
}

/// @notice The check after the setup: it passes on what the manifest says, and one wrong value in any section fails it, with
///         that value's name. scripts/test/e2e/setup.test.ts makes the setup with the real batch.
contract LaunchConfigTest is LaunchFixture {
    ConfigChecksHarness internal checks;
    LaunchInput.Deployed internal d;
    LaunchConfig.Config internal config;
    address[] internal known;
    address[] internal views;
    uint32 internal constant MON = 20_815; // 2026-12-28

    function setUp() public override {
        super.setUp();
        checks = new ConfigChecksHarness();
        input.clsr = LaunchInput.Clsr(address(new ClsrToken(1e27, makeAddr("holder"))), "CLSR", makeAddr("holder"));
        d = script.deploy(input, deployer);
        new StakingHarness().deploy(input);
        for (uint256 k; k < input.assets.length; ++k) {
            views.push(StockViews(d.stockViews).create(input.assets[k].token));
            known.push(views[k]);
        }
        address other = address(new MockB20("OTHERc", 1e18));
        MockB20Factory(B20_FACTORY).setInitialized(other, true);
        known.push(StockViews(d.stockViews).create(other));
        _configure();
        vm.startPrank(d.timelock);
        _apply();
    }

    /// @dev Four days of one week, with a holiday between them.
    function _configure() private {
        for (uint32 day = MON; day < MON + 4; ++day) {
            config.dayIds.push(day);
            config.openTs.push(uint256(day) * 86_400 + 52_200);
            config.closeTs.push(uint256(day) * 86_400 + 75_600);
        }
        config.strikeBps = [-150, int256(150)];
        config.edgeBps = [-150, int256(150)];
        (config.baseFeeBps, config.rampMaxBps) = (25, 250);
        (config.closeBounty, config.batchBounty, config.listingBounty) = (2e6, 1e6, 3e6);
        config.tiers = [uint256(1e21), 1e22, 1e23];
        (config.maxBudgetBps, config.maxReservedBps, config.exitFeeBps) = (500, 5_000, 25);
        config.tieBandBps = [uint256(50), 60];
        config.volBps = [uint256(300), 410];
        config.budgets = [uint256(140e6), 150e6];
    }

    function _apply() private {
        for (uint256 k; k < config.dayIds.length; ++k) {
            _session(config.dayIds[k], config.openTs[k], config.closeTs[k]);
        }
        for (uint256 k; k < input.assets.length; ++k) {
            StockTokenAllowList(d.allowList).setAsset(views[k], _asset(k));
        }
        MarketFactory factory = MarketFactory(d.factory);
        factory.setTemplate(_two(-150, 150), _two(-150, 150));
        factory.setFees(25, 250);
        factory.setListingBounty(3e6);
        SettlementOracle(d.oracle).setBounties(2e6, 1e6);
        HousePool(d.pool).setLimits(500, 5_000, 25);
        ClsrStaking(d.staking).setTiers([uint256(1e21), 1e22, 1e23]);
        Timelock(payable(d.timelock)).setMinDelay(1 hours);
    }

    function _two(int16 a, int16 b) private pure returns (int16[] memory list) {
        list = new int16[](2);
        (list[0], list[1]) = (a, b);
    }

    function _session(uint256 day, uint256 openTs, uint256 closeTs) private {
        uint32[] memory days_ = new uint32[](1);
        IExchangeCalendar.Session[] memory s = new IExchangeCalendar.Session[](1);
        (days_[0], s[0]) = (uint32(day), IExchangeCalendar.Session(uint64(openTs), uint64(closeTs)));
        ExchangeCalendar(d.calendar).setSessions(days_, s);
    }

    function _asset(uint256 k) private view returns (IStockTokenAllowList.Asset memory) {
        return IStockTokenAllowList.Asset({
            clFeed: input.assets[k].clFeed,
            tickPrice8: uint32(input.assets[k].tickPrice8),
            tieBandBps: uint16(config.tieBandBps[k]),
            volBps: uint16(config.volBps[k]),
            budgetAbove: uint96(config.budgets[k]),
            budgetRange: uint96(config.budgets[k]),
            listed: true
        });
    }

    function _passes() private view {
        checks.checkConfig(input, config, d, known);
    }

    function _fails(string memory what) private {
        vm.stopPrank();
        vm.expectRevert(abi.encodeWithSelector(DeployedChecks.WrongValue.selector, what));
        checks.checkConfig(input, config, d, known);
        vm.startPrank(d.timelock);
    }

    function test_passesOnTheManifestsValues() public view {
        _passes();
        checks.checkDelay(d, 1 hours);
    }

    function test_calendar_aWrongAMissingAndAnExtraDay() public {
        uint256 open = config.openTs[1];
        _session(MON + 1, open, open + 12_600); // an early close that the manifest does not have
        _fails(string.concat("calendar: day ", vm.toString(uint256(MON + 1))));
        _session(MON + 1, 0, 0);
        _fails(string.concat("calendar: day ", vm.toString(uint256(MON + 1))));
        _session(MON + 1, open, config.closeTs[1]);
        _passes();
        uint256 extra = MON + 7;
        _session(extra, extra * 86_400 + 52_200, extra * 86_400 + 75_600);
        _fails(string.concat("calendar: day ", vm.toString(extra)));
        _session(extra, 0, 0);
        extra = MON - 3;
        _session(extra, extra * 86_400 + 52_200, extra * 86_400 + 75_600);
        _fails(string.concat("calendar: day ", vm.toString(extra)));
    }

    /// @dev Only for the days that are named: a day with markets keeps its times, whatever the manifest says.
    function test_calendar_namedDaysMayDiffer() public {
        uint256 open = config.openTs[1];
        uint256 extra = MON + 7;
        _session(MON + 1, open, open + 12_600);
        _session(extra, extra * 86_400 + 52_200, extra * 86_400 + 75_600);
        config.otherDays.push(extra);
        _fails(string.concat("calendar: day ", vm.toString(uint256(MON + 1))));
        config.otherDays.push(MON + 1);
        _passes();
        _session(MON + 2, 0, 0);
        _fails(string.concat("calendar: day ", vm.toString(uint256(MON + 2))));
    }

    function test_assets_eachWrongField() public {
        StockTokenAllowList list = StockTokenAllowList(d.allowList);
        address token = views[1];
        IStockTokenAllowList.Asset memory a = _asset(1);
        a.listed = false;
        list.setAsset(token, a);
        _fails("PLTR: listed");
        a = _asset(1);
        a.clFeed = input.assets[0].clFeed;
        list.setAsset(token, a);
        _fails("PLTR: feed");
        a = _asset(1);
        a.tickPrice8 = 5_000_000;
        list.setAsset(token, a);
        _fails("PLTR: tick");
        a = _asset(1);
        a.tieBandBps = 50;
        list.setAsset(token, a);
        _fails("PLTR: tie band");
        a = _asset(1);
        a.volBps = 300;
        list.setAsset(token, a);
        _fails("PLTR: volatility");
        a = _asset(1);
        a.budgetAbove = 1_500e6; // a zero too many
        list.setAsset(token, a);
        _fails("PLTR: budget of ABOVE");
        a = _asset(1);
        a.budgetRange = 140e6;
        list.setAsset(token, a);
        _fails("PLTR: budget of RANGE");
        list.setAsset(token, _asset(1));
        _passes();
    }

    function test_assets_oneThatTheManifestDoesNotHave() public {
        address extra = known[known.length - 1];
        IStockTokenAllowList.Asset memory a = _asset(0);
        StockTokenAllowList(d.allowList).setAsset(extra, a);
        _fails(string.concat("not listed: ", vm.toString(extra)));
        a.listed = false;
        StockTokenAllowList(d.allowList).setAsset(extra, a);
        _passes();
    }

    function test_template_feesAndBounties() public {
        MarketFactory factory = MarketFactory(d.factory);
        factory.setTemplate(_two(-150, 300), _two(-150, 150));
        _fails("template: strikes");
        factory.setTemplate(new int16[](0), _two(-150, 150));
        _fails("template: strikes");
        factory.setTemplate(_two(-150, 150), _two(-300, 150));
        _fails("template: edges");
        factory.setTemplate(_two(-150, 150), _two(-150, 150));
        factory.setFees(50, 250);
        _fails("fees: base");
        factory.setFees(25, 200);
        _fails("fees: ramp");
        factory.setFees(25, 250);
        factory.setListingBounty(1e6);
        _fails("bounties: listing");
        factory.setListingBounty(3e6);
        SettlementOracle(d.oracle).setBounties(1e6, 1e6);
        _fails("bounties: close");
        SettlementOracle(d.oracle).setBounties(2e6, 2e6);
        _fails("bounties: batch");
        SettlementOracle(d.oracle).setBounties(2e6, 1e6);
        _passes();
    }

    function test_pool_andStaking() public {
        HousePool(d.pool).setLimits(75, 5_000, 25);
        _fails("pool limits: one market");
        HousePool(d.pool).setLimits(500, 4_000, 25);
        _fails("pool limits: all open ones");
        HousePool(d.pool).setLimits(500, 5_000, 0);
        _fails("pool limits: exit fee");
        HousePool(d.pool).setLimits(500, 5_000, 25);
        ClsrStaking(d.staking).setTiers([uint256(1e21), 1e22, 2e23]);
        _fails("staking tiers");
        config.tiers = new uint256[](0); // not launched: nothing to compare
        _passes();
    }

    function test_delay_noneAndAnotherPhases() public {
        vm.stopPrank();
        vm.expectRevert(abi.encodeWithSelector(DeployedChecks.WrongValue.selector, "timelock: the delay of this phase"));
        checks.checkDelay(d, 48 hours);
        vm.prank(d.timelock);
        Timelock(payable(d.timelock)).setMinDelay(0);
        vm.expectRevert(abi.encodeWithSelector(DeployedChecks.WrongValue.selector, "timelock: a delay after the setup"));
        checks.checkDelay(d, 0);
    }
}
