// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {DeployMainnet} from "../script/DeployMainnet.s.sol";
import {DeployStaking} from "../script/DeployStaking.s.sol";
import {DeployedChecks} from "../script/DeployedChecks.sol";
import {LaunchChecks} from "../script/LaunchChecks.sol";
import {LaunchInput} from "../script/LaunchInput.sol";
import {ClsrStaking} from "../src/ClsrStaking.sol";
import {ClsrToken} from "../src/ClsrToken.sol";
import {IExchangeCalendar} from "../src/interfaces/IExchangeCalendar.sol";
import {IStockTokenAllowList} from "../src/interfaces/IStockTokenAllowList.sol";
import {MockBeacon} from "./mocks/MockBeacon.sol";
import {MockProxy} from "./mocks/MockProxy.sol";
import {MockSafe} from "./mocks/MockSafe.sol";
import {MockTaxToken} from "./mocks/MockTaxToken.sol";
import {LaunchFixture} from "./utils/LaunchFixture.sol";
import {Vm} from "forge-std/Vm.sol";
import {Timelock} from "solady/accounts/Timelock.sol";
import {ERC20} from "solady/tokens/ERC20.sol";

contract DeployStakingHarness is DeployStaking {
    function deploy(LaunchInput.Input memory i, address sender) external returns (address) {
        return _deploy(i, sender);
    }
}

/// @dev Returns true from every transfer and moves nothing.
contract SilentToken is ERC20 {
    constructor(address holder) {
        _mint(holder, 1e18);
    }

    function name() public pure override returns (string memory) {
        return "Silent";
    }

    function symbol() public pure override returns (string memory) {
        return "CLSR";
    }

    function transferFrom(address, address, uint256) public pure override returns (bool) {
        return true;
    }
}

/// @dev Delivers a pull in full and cuts a plain transfer: what an unstaker would lose.
contract ExitCutToken is ERC20 {
    constructor(address holder) {
        _mint(holder, 1e18);
    }

    function name() public pure override returns (string memory) {
        return "Exit cut";
    }

    function symbol() public pure override returns (string memory) {
        return "CLSR";
    }

    function transfer(address to, uint256 amount) public override returns (bool) {
        super.transfer(to, amount);
        _burn(to, amount / 100);
        return true;
    }
}

contract DeployMainnetTest is LaunchFixture {
    // ------------------------------------------------------------------ the deploy

    function test_deploy_addressesAreThePredictedOnes() public {
        LaunchInput.Deployed memory p = LaunchInput.predict(deployer, stakingDeployer);
        LaunchInput.Deployed memory d = script.deploy(input, deployer);
        assertEq(abi.encode(d), abi.encode(p));
        assertEq(vm.getNonce(deployer), 11, "eleven transactions");
        assertEq(vm.getNonce(stakingDeployer), 0, "the staking deployer sent nothing");
        address[10] memory made = [
            p.priorMath,
            p.marketSettlement,
            p.marketImpl,
            p.timelock,
            p.calendar,
            p.allowList,
            p.pool,
            p.router,
            p.oracle,
            p.factory
        ];
        for (uint256 k; k < made.length; ++k) {
            assertGt(made[k].code.length, 0, vm.toString(k));
        }
        assertEq(p.staking.code.length, 0, "only reserved");
    }

    /// @dev The same accounts and addresses as in scripts/launch/deploy.test.ts: both predictions say the same.
    function test_predict_knownAddresses() public pure {
        LaunchInput.Deployed memory p =
            LaunchInput.predict(0x1111111111111111111111111111111111111111, 0x1212121212121212121212121212121212121212);
        string memory all = string.concat(
            vm.toString(p.priorMath),
            vm.toString(p.marketSettlement),
            vm.toString(p.marketImpl),
            vm.toString(p.timelock),
            vm.toString(p.calendar)
        );
        all = string.concat(
            all,
            vm.toString(p.allowList),
            vm.toString(p.pool),
            vm.toString(p.router),
            vm.toString(p.oracle),
            vm.toString(p.factory)
        );
        assertEq(
            keccak256(bytes(string.concat(all, vm.toString(p.staking)))),
            0xfde9ac4180f3a54a9de221305c580b7a44a14fa803432498be55b7f9f2e7c6fa
        );
    }

    /// @dev No parameter is set, and USDG is never called: the deployer needs none and gets none.
    function test_deploy_configuresNothingAndMovesNothing() public {
        vm.recordLogs();
        vm.expectCall(USDG, "", 0);
        LaunchInput.Deployed memory d = script.deploy(input, deployer);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 k; k < logs.length; ++k) {
            bytes32 topic = logs[k].topics[0];
            assertTrue(topic != IExchangeCalendar.SessionSet.selector, "no session");
            assertTrue(topic != IStockTokenAllowList.AssetSet.selector, "no asset");
        }
        assertEq(Timelock(payable(d.timelock)).minDelay(), 0);
    }

    // ------------------------------------------------------------------ refusals: chain, input, accounts

    function test_refuses_wrongChain() public {
        vm.chainId(1);
        vm.expectRevert(abi.encodeWithSelector(LaunchChecks.WrongChain.selector, 1));
        script.deploy(input, deployer);
    }

    function test_refuses_inputOfAnotherManifest() public {
        script.checkHash(input, input.manifestHash);
        vm.expectRevert(abi.encodeWithSelector(LaunchChecks.StaleInput.selector, input.manifestHash, bytes32("other")));
        script.checkHash(input, bytes32("other"));
    }

    function test_refuses_anotherSender() public {
        vm.expectRevert(abi.encodeWithSelector(LaunchChecks.WrongSender.selector, address(this), deployer));
        script.deploy(input, address(this));
    }

    function test_refuses_usedDeployer() public {
        vm.setNonce(deployer, 1);
        vm.expectRevert(abi.encodeWithSelector(LaunchChecks.DeployerUsed.selector, deployer, 1));
        script.deploy(input, deployer);
    }

    function test_refuses_usedStakingDeployer() public {
        vm.setNonce(stakingDeployer, 1);
        vm.expectRevert(abi.encodeWithSelector(LaunchChecks.StakingDeployerUsed.selector, stakingDeployer, 1));
        script.deploy(input, deployer);
    }

    function test_refuses_delaysOutsideTheRules() public {
        uint256[4] memory launch = [uint256(0), 1 hours - 1, 48 hours + 1, type(uint256).max];
        for (uint256 k; k < launch.length; ++k) {
            input.launchDelay = launch[k];
            _refusesDelay("launchDelaySeconds", launch[k]);
        }
        input.launchDelay = 1 hours;
        uint256[3] memory last = [uint256(0), 48 hours - 1, 30 days + 1];
        for (uint256 k; k < last.length; ++k) {
            input.finalDelay = last[k];
            _refusesDelay("delaySeconds", last[k]);
        }
    }

    function _refusesDelay(string memory which, uint256 delay) internal {
        vm.expectRevert(abi.encodeWithSelector(LaunchChecks.DelayOutsideRules.selector, which, delay));
        script.deploy(input, deployer);
    }

    function test_refuses_librariesThatAreNotLinked() public {
        script.useLibrariesAsBuilt();
        vm.expectPartialRevert(DeployMainnet.LibrariesNotLinked.selector);
        script.deploy(input, deployer);
    }

    // ------------------------------------------------------------------ refusals: multisigs

    function test_refuses_multisigWithoutCode() public {
        for (uint256 k; k < input.multisigs.length; ++k) {
            LaunchInput.Multisig memory m = input.multisigs[k];
            bytes memory code = m.at.code;
            vm.etch(m.at, "");
            vm.expectRevert(abi.encodeWithSelector(LaunchChecks.MultisigWithoutCode.selector, m.role, m.at));
            script.deploy(input, deployer);
            vm.etch(m.at, code);
        }
    }

    function test_refuses_usedMultisig() public {
        for (uint256 k; k < input.multisigs.length; ++k) {
            LaunchInput.Multisig memory m = input.multisigs[k];
            MockSafe(m.at).setNonce(1);
            vm.expectRevert(abi.encodeWithSelector(LaunchChecks.MultisigUsed.selector, m.role, 1));
            script.deploy(input, deployer);
            MockSafe(m.at).setNonce(0);
        }
    }

    function test_refuses_otherOwners() public {
        address[] memory signers = input.multisigs[0].owners;
        address last = signers[4];
        signers[4] = makeAddr("somebody else");
        MockSafe(owner).setup(signers, 3); // one replaced
        _refusesOwners();
        address[] memory more = new address[](6);
        for (uint256 k; k < 4; ++k) {
            more[k] = signers[k];
        }
        (more[4], more[5]) = (last, makeAddr("one more"));
        MockSafe(owner).setup(more, 3); // one added
        _refusesOwners();
        signers[4] = signers[3];
        MockSafe(owner).setup(signers, 3); // one twice, so another is missing
        _refusesOwners();
    }

    function _refusesOwners() internal {
        vm.expectRevert(abi.encodeWithSelector(LaunchChecks.MultisigOwnersDiffer.selector, "owner"));
        script.deploy(input, deployer);
    }

    /// @dev A Safe lists its owners in its own order.
    function test_accepts_ownersInAnotherOrder() public {
        address[] memory signers = input.multisigs[1].owners;
        (signers[0], signers[3]) = (signers[3], signers[0]);
        MockSafe(guardian).setup(signers, 2);
        script.deploy(input, deployer);
    }

    function test_refuses_otherThreshold() public {
        MockSafe(guardian).setup(input.multisigs[1].owners, 1);
        vm.expectRevert(abi.encodeWithSelector(LaunchChecks.MultisigThresholdDiffers.selector, "guardian", 1));
        script.deploy(input, deployer);
    }

    function test_refuses_sharedSigner() public {
        address shared = input.multisigs[0].owners[2];
        input.multisigs[1].owners[3] = shared;
        MockSafe(guardian).setup(input.multisigs[1].owners, 2);
        vm.expectRevert(abi.encodeWithSelector(LaunchChecks.SharedSigner.selector, shared));
        script.deploy(input, deployer);
    }

    /// @dev The number of multisigs is the manifest's: one more is checked like the others.
    function test_checks_anOptionalMultisig() public {
        address seed = makeAddr("seed multisig");
        _multisig("seed", seed, 3, 2);
        MockSafe(seed).setNonce(7);
        vm.expectRevert(abi.encodeWithSelector(LaunchChecks.MultisigUsed.selector, "seed", 7));
        script.deploy(input, deployer);
        MockSafe(seed).setNonce(0);
        script.deploy(input, deployer);
    }

    // ------------------------------------------------------------------ refusals: outside contracts

    function test_refuses_otherCode() public {
        _refusesCode("USDG", USDG);
        _refusesCode("Permit2", PERMIT2);
        _refusesCode("beacon", BEACON);
        _refusesCode("NVDA", input.assets[0].token);
        _refusesCode("PLTR", input.assets[1].token);
    }

    function _refusesCode(string memory what, address at) internal {
        bytes memory code = at.code;
        bytes[2] memory other = [bytes(""), bytes.concat(code, hex"00")];
        for (uint256 k; k < other.length; ++k) {
            vm.etch(at, other[k]);
            vm.expectRevert(abi.encodeWithSelector(LaunchChecks.UnexpectedCode.selector, what, at, at.codehash));
            script.deploy(input, deployer);
        }
        vm.etch(at, code);
    }

    /// @dev NVDA is read also when it is no launch stock.
    function test_refuses_otherNvdaCode_whenItIsNotListed() public {
        address nvda = input.assets[0].token;
        input.assets[0] = input.assets[1];
        input.assets.pop();
        script.deploy(input, deployer);
        vm.setNonceUnsafe(deployer, 0);
        vm.etch(nvda, hex"00");
        vm.expectRevert(abi.encodeWithSelector(LaunchChecks.UnexpectedCode.selector, "NVDA", nvda, nvda.codehash));
        script.deploy(input, deployer);
    }

    function _refusesFeed(string memory reason) internal {
        vm.expectRevert(abi.encodeWithSelector(LaunchChecks.BadFeed.selector, "PLTR", reason));
        script.deploy(input, deployer);
    }

    function _pltrFeed(address feed) internal {
        input.assets[1].clFeed = feed;
    }

    function test_refuses_feedWithoutCode() public {
        _pltrFeed(makeAddr("nothing"));
        _refusesFeed("it has no code");
    }

    function test_refuses_feedDecimals() public {
        MockProxy f = new MockProxy(18, "RHPLTR / USD");
        f.push(1e18, block.timestamp);
        _pltrFeed(address(f));
        _refusesFeed("it does not have 8 decimals");
    }

    function test_refuses_feedOfAnotherTicker() public {
        _pltrFeed(address(feeds[0]));
        _refusesFeed("its description does not name the ticker");
    }

    function test_accepts_theOtherDescription() public {
        MockProxy f = new MockProxy(8, "Robinhood PLTR / USD");
        f.push(19_100_000_000, block.timestamp);
        _pltrFeed(address(f));
        script.deploy(input, deployer);
    }

    function test_refuses_feedWithAccessController() public {
        feeds[1].setAccessController(address(this));
        _refusesFeed("it has an access controller");
    }

    function test_refuses_feedWithoutTheProxyShape() public {
        address feed = address(feeds[1]);
        vm.mockCall(feed, abi.encodeWithSignature("phaseId()"), abi.encode(uint16(0)));
        _refusesFeed("it does not have the shape of a proxy");
        vm.clearMockedCalls();
        vm.mockCall(feed, abi.encodeWithSignature("aggregator()"), abi.encode(address(0)));
        _refusesFeed("it does not have the shape of a proxy");
        vm.clearMockedCalls();
        address other = feeds[0].aggregator();
        vm.mockCall(feed, abi.encodeWithSignature("aggregator()"), abi.encode(other));
        _refusesFeed("it does not have the shape of a proxy");
    }

    /// @dev The aggregator's code holds the address of its SVR proxy as an immutable (settlement spec C31).
    function test_refuses_svrProxy() public {
        address aggregator = feeds[1].aggregator();
        vm.etch(aggregator, bytes.concat(aggregator.code, abi.encode(address(feeds[1]))));
        _refusesFeed("it is the SVR proxy of its aggregator");
    }

    function test_refuses_feedWithoutAnAnswer() public {
        MockProxy f = new MockProxy(8, "RHPLTR / USD");
        _pltrFeed(address(f));
        _refusesFeed("its answer is not a price"); // no round yet
        f.push(int256(type(int64).max) + 1, block.timestamp);
        _refusesFeed("its answer is not a price");
    }

    function test_refuses_feedOffThePriceScale() public {
        feeds[1].push(20 * 50_000_000 - 1, block.timestamp);
        _refusesFeed("its answer is off the price scale");
        feeds[1].push(1_000_000 * 50_000_000 + 1, block.timestamp);
        _refusesFeed("its answer is off the price scale");
        feeds[1].push(20 * 50_000_000, block.timestamp);
        script.deploy(input, deployer);
    }

    function test_refuses_feedThatDisagreesWithItsAggregator() public {
        bytes memory read = abi.encodeWithSignature("latestRoundData()");
        address aggregator = feeds[1].aggregator();
        vm.mockCall(aggregator, read, abi.encode(uint80(2), int256(19_100_000_000), NOW, NOW, uint80(2)));
        _refusesFeed("it disagrees with its aggregator");
        vm.mockCall(aggregator, read, abi.encode(uint80(1), int256(19_100_000_001), NOW, NOW, uint80(1)));
        _refusesFeed("it disagrees with its aggregator");
    }

    function test_accepts_anAggregatorClosedToDirectReads() public {
        vm.mockCallRevert(feeds[1].aggregator(), abi.encodeWithSignature("latestRoundData()"), "No access");
        script.deploy(input, deployer);
    }

    // ------------------------------------------------------------------ $CLSR

    function _clsr(address token) internal {
        input.clsr = LaunchInput.Clsr(token, "CLSR", makeAddr("holder"));
    }

    function _refusesClsr(string memory reason) internal {
        vm.expectRevert(abi.encodeWithSelector(LaunchChecks.BadClsr.selector, reason));
        script.deploy(input, deployer);
    }

    function test_clsr_plainTokenPasses_andNothingOfItMoves() public {
        ClsrToken token = new ClsrToken(1e27, makeAddr("holder"));
        _clsr(address(token));
        script.deploy(input, deployer);
        assertEq(token.balanceOf(makeAddr("holder")), 1e27);
        assertEq(vm.getNonce(deployer), 11, "the check sent nothing");
    }

    function test_clsr_refusals() public {
        _clsr(makeAddr("nothing"));
        _refusesClsr("it has no code");

        _clsr(address(new ClsrToken(1e27, makeAddr("holder"))));
        address token = input.clsr.token;
        vm.mockCall(token, abi.encodeWithSignature("decimals()"), abi.encode(uint8(6)));
        _refusesClsr("it does not have 18 decimals");
        vm.clearMockedCalls();
        vm.mockCall(token, abi.encodeWithSignature("totalSupply()"), abi.encode(uint256(0)));
        _refusesClsr("it has no supply");
        vm.clearMockedCalls();
        input.clsr.symbol = "clsr";
        _refusesClsr("its symbol is not the manifest's");
        input.clsr.symbol = "CLSR";
        input.clsr.holder = makeAddr("nobody");
        _refusesClsr("the manifest's holder has none");
    }

    function test_clsr_refusesTransfersThatDoNotDeliver() public {
        address holder = makeAddr("holder");
        MockTaxToken tax = new MockTaxToken();
        tax.mint(holder, 1e24);
        tax.setCut(1);
        _clsr(address(tax));
        input.clsr.symbol = "TAX";
        _refusesClsr("transferFrom does not deliver the exact amount");

        _clsr(address(new SilentToken(holder)));
        _refusesClsr("transferFrom does not deliver the exact amount");

        _clsr(address(new ExitCutToken(holder)));
        _refusesClsr("transfer does not deliver the exact amount");
    }

    // ------------------------------------------------------------------ the checks after the deploy

    /// @dev They are part of the simulated deploy: a value that only shows afterwards stops it before anything is sent.
    function test_deploy_runsTheChecksOnItsOwnResult() public {
        uint256 before = vm.snapshotState();
        MockBeacon(BEACON).setImplementation(address(0));
        _wrong("allow list: genuine NVDA");
        script.deploy(input, deployer);
        vm.revertToState(before);

        before = vm.snapshotState();
        input.signed.haltSeconds = 1_800;
        _wrong("HALT_BEFORE_CLOSE");
        script.deploy(input, deployer);
        vm.revertToState(before);

        input.stakingDeployer = guardian; // a contract at nonce 0
        vm.setNonceUnsafe(guardian, 0);
        _wrong("staking deployer: no role");
        script.deploy(input, deployer);
    }

    function _wrong(string memory what) internal {
        vm.expectRevert(abi.encodeWithSelector(DeployedChecks.WrongValue.selector, what));
    }

    /// @dev One constructor value after the other is made wrong, and the check must name it.
    function test_checkLinks_namesEachWrongLink() public {
        LaunchInput.Deployed memory d = script.deploy(input, deployer);
        script.checkLinks(input, d);
        _link(d, d.marketImpl, "USDG()", "market implementation: USDG");
        _link(d, d.marketImpl, "PERMIT2()", "market implementation: Permit2");
        _link(d, d.calendar, "timelock()", "calendar: timelock");
        _link(d, d.calendar, "factory()", "calendar: factory");
        _link(d, d.allowList, "BEACON()", "allow list: beacon");
        _link(d, d.allowList, "PROXY_CODEHASH()", "allow list: proxy code hash");
        _link(d, d.allowList, "timelock()", "allow list: timelock");
        _link(d, d.pool, "USDG()", "pool: USDG");
        _link(d, d.pool, "router()", "pool: router");
        _link(d, d.pool, "factory()", "pool: factory");
        _link(d, d.pool, "timelock()", "pool: timelock");
        _link(d, d.router, "USDG()", "router: USDG");
        _link(d, d.router, "pool()", "router: pool");
        _link(d, d.router, "factory()", "router: factory");
        _link(d, d.router, "oracle()", "router: oracle");
        _link(d, d.router, "timelock()", "router: timelock");
        _link(d, d.router, "treasury()", "router: treasury");
        _link(d, d.oracle, "factory()", "oracle: factory");
        _link(d, d.oracle, "router()", "oracle: router");
        _link(d, d.oracle, "timelock()", "oracle: timelock");
        _link(d, d.factory, "calendar()", "factory: calendar");
        _link(d, d.factory, "allowList()", "factory: allow list");
        _link(d, d.factory, "pool()", "factory: pool");
        _link(d, d.factory, "oracle()", "factory: oracle");
        _link(d, d.factory, "router()", "factory: router");
        _link(d, d.factory, "staking()", "factory: staking");
        _link(d, d.factory, "marketImpl()", "factory: market implementation");
        _link(d, d.factory, "timelock()", "factory: timelock");
        _link(d, d.factory, "guardian()", "factory: guardian");
    }

    function _link(LaunchInput.Deployed memory d, address at, string memory getter, string memory what) internal {
        vm.mockCall(at, abi.encodeWithSignature(getter), abi.encode(address(0xBAD)));
        _wrong(what);
        script.checkLinks(input, d);
        vm.clearMockedCalls();
    }

    function test_checkRoles_namesEachWrongRole() public {
        LaunchInput.Deployed memory d = script.deploy(input, deployer);
        script.checkRoles(input, d);
        _role(d, deployer, 0, true, "timelock: no admin");
        _role(d, deployer, 1, true, "timelock: proposer");
        _role(d, owner, 2, true, "timelock: open executor");
        _role(d, 0x0303030303030303030303030303030303030303, 2, false, "timelock: open executor");
        _role(d, deployer, 3, true, "timelock: cancellers");
        _role(d, guardian, 3, false, "timelock: cancellers");
        LaunchInput.Input memory i = input;
        i.stakingDeployer = guardian;
        _wrong("staking deployer: no role");
        script.checkRoles(i, d);
        i.stakingDeployer = treasury;
        _wrong("deployers: no other role");
        script.checkRoles(i, d);
    }

    /// @dev The timelock itself may change its roles, so a wrong one is planted that way.
    function _role(LaunchInput.Deployed memory d, address who, uint256 role, bool active, string memory what) internal {
        uint256 before = vm.snapshotState();
        vm.prank(d.timelock);
        Timelock(payable(d.timelock)).setRole(who, role, active);
        _wrong(what);
        script.checkRoles(input, d);
        vm.revertToState(before);
    }

    function test_checkConstants_namesEachWrongConstant() public {
        LaunchInput.Deployed memory d = script.deploy(input, deployer);
        script.checkConstants(input, d);
        _constant(d, d.router, "TREASURY_BPS()", "fee split: treasury");
        _constant(d, d.router, "BOUNTY_BPS()", "fee split: bounties");
        _constant(d, d.router, "BUILDER_BPS()", "fee split: builder");
        _constant(d, d.oracle, "SETTLE_DELAY()", "SETTLE_DELAY");
        _constant(d, d.oracle, "SETTLE_WINDOW()", "SETTLE_WINDOW");
        _constant(d, d.oracle, "MAX_BOUNTY()", "oracle: MAX_BOUNTY");
        _constant(d, d.oracle, "JUMP_FACTOR()", "JUMP_FACTOR");
        _constant(d, d.oracle, "CL_GAS()", "CL_GAS");
        _constant(d, d.pool, "MAX_BUDGET_BPS_CAP()", "MAX_BUDGET_BPS_CAP");
        _constant(d, d.pool, "MAX_RESERVED_BPS_CAP()", "MAX_RESERVED_BPS_CAP");
        _constant(d, d.pool, "EXIT_FEE_BPS_CAP()", "EXIT_FEE_BPS_CAP");
        _constant(d, d.pool, "QUEUE_MATURITY()", "QUEUE_MATURITY");
        _constant(d, d.pool, "FREEZE_BEFORE_HALT()", "FREEZE_BEFORE_HALT");
        input.signed.haltSeconds = 1_800;
        _wrong("HALT_BEFORE_CLOSE");
        script.checkConstants(input, d);
        input.signed.poolBps = 8_500;
        _wrong("fee split: pool");
        script.checkConstants(input, d);
    }

    function _constant(LaunchInput.Deployed memory d, address at, string memory getter, string memory what) internal {
        vm.mockCall(at, abi.encodeWithSignature(getter), abi.encode(uint256(1)));
        _wrong(what);
        script.checkConstants(input, d);
        vm.clearMockedCalls();
    }

    function test_checkNotConfigured_seesASessionAStockAndADelay() public {
        LaunchInput.Deployed memory d = script.deploy(input, deployer);
        script.checkNotConfigured(input, d);
        uint256 before = vm.snapshotState();

        uint32 day = uint32(NOW / 1 days) + 3; // Monday 2026-12-28
        uint32[] memory days_ = new uint32[](1);
        IExchangeCalendar.Session[] memory sessions = new IExchangeCalendar.Session[](1);
        (days_[0], sessions[0]) =
        (day, IExchangeCalendar.Session(uint64(day) * 86_400 + 52_200, uint64(day) * 86_400 + 75_600));
        vm.prank(d.timelock);
        IExchangeCalendar(d.calendar).setSessions(days_, sessions);
        _wrong("calendar: no session before the setup");
        script.checkNotConfigured(input, d);
        vm.revertToState(before);

        before = vm.snapshotState();
        vm.prank(d.timelock);
        IStockTokenAllowList(d.allowList)
            .setAsset(
                input.assets[1].token,
                IStockTokenAllowList.Asset({
                    clFeed: input.assets[1].clFeed,
                    tickPrice8: 50_000_000,
                    tieBandBps: 50,
                    volBps: 410,
                    budgetAbove: 1,
                    budgetRange: 1,
                    listed: false
                })
            );
        _wrong("allow list: no stock before the setup");
        script.checkNotConfigured(input, d);
        vm.revertToState(before);

        vm.prank(d.timelock);
        Timelock(payable(d.timelock)).setMinDelay(1 hours);
        _wrong("timelock: no delay before the setup");
        script.checkNotConfigured(input, d);
    }

    // ------------------------------------------------------------------ staking

    function test_staking_landsAtTheReservedAddress() public {
        ClsrToken token = new ClsrToken(1e27, makeAddr("holder"));
        LaunchInput.Deployed memory d = script.deploy(input, deployer); // no $CLSR yet
        DeployStakingHarness second = new DeployStakingHarness();

        vm.expectRevert(DeployStaking.ClsrNotLaunched.selector);
        second.deploy(input, stakingDeployer);

        _clsr(address(token));
        vm.expectRevert(abi.encodeWithSelector(LaunchChecks.WrongSender.selector, deployer, stakingDeployer));
        second.deploy(input, deployer);

        address staking = second.deploy(input, stakingDeployer);
        assertEq(staking, d.staking);
        assertEq(ClsrStaking(staking).token(), address(token));
        assertEq(ClsrStaking(staking).timelock(), d.timelock);
        assertEq(vm.getNonce(stakingDeployer), 1);

        vm.expectRevert(abi.encodeWithSelector(LaunchChecks.StakingDeployerUsed.selector, stakingDeployer, 1));
        second.deploy(input, stakingDeployer);
    }

    function test_staking_refusals() public {
        DeployStakingHarness second = new DeployStakingHarness();
        _clsr(address(new ClsrToken(1e27, makeAddr("holder"))));
        address factory = LaunchInput.predict(deployer, stakingDeployer).factory;
        vm.expectRevert(abi.encodeWithSelector(DeployStaking.NoFactory.selector, factory));
        second.deploy(input, stakingDeployer);

        vm.chainId(1);
        vm.expectRevert(abi.encodeWithSelector(LaunchChecks.WrongChain.selector, 1));
        second.deploy(input, stakingDeployer);
        vm.chainId(4663);

        script.deploy(input, deployer);
        vm.mockCall(factory, abi.encodeWithSignature("staking()"), abi.encode(address(0xBAD)));
        _wrong("factory: staking");
        second.deploy(input, stakingDeployer);
        vm.clearMockedCalls();

        _clsr(address(new ExitCutToken(makeAddr("holder"))));
        vm.expectRevert(
            abi.encodeWithSelector(LaunchChecks.BadClsr.selector, "transfer does not deliver the exact amount")
        );
        second.deploy(input, stakingDeployer);
    }
}
