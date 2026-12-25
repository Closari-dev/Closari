// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {DeployMainnet} from "../script/DeployMainnet.s.sol";
import {DeployStaking} from "../script/DeployStaking.s.sol";
import {DeployedChecks} from "../script/DeployedChecks.sol";
import {LaunchChecks} from "../script/LaunchChecks.sol";
import {LaunchInput} from "../script/LaunchInput.sol";
import {ClsrStaking} from "../src/ClsrStaking.sol";
import {ClsrToken} from "../src/ClsrToken.sol";
import {HousePool} from "../src/HousePool.sol";
import {StockViews} from "../src/base/StockViews.sol";
import {IExchangeCalendar} from "../src/interfaces/IExchangeCalendar.sol";
import {IStockTokenAllowList} from "../src/interfaces/IStockTokenAllowList.sol";
import {MockProxy} from "./mocks/MockProxy.sol";
import {MockTaxToken} from "./mocks/MockTaxToken.sol";
import {MockUSDG} from "./mocks/MockUSDG.sol";
import {ISafeSetup, LaunchFixture} from "./utils/LaunchFixture.sol";
import {Vm} from "forge-std/Vm.sol";
import {Timelock} from "solady/accounts/Timelock.sol";
import {ERC20} from "solady/tokens/ERC20.sol";

contract DeployStakingHarness is DeployStaking {
    function deploy(LaunchInput.Input memory i, address sender) external returns (address) {
        return _deploy(i, sender, 0);
    }

    function check(LaunchInput.Input memory i) external returns (address) {
        return _deploy(i, address(0), 1);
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

/// @dev A plain token that counts its transfers.
contract CountingToken is ClsrToken {
    uint256 public moves;

    constructor(address holder) ClsrToken(1e27, holder) {}

    function transfer(address to, uint256 amount) public override returns (bool) {
        ++moves;
        return super.transfer(to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) public override returns (bool) {
        ++moves;
        return super.transferFrom(from, to, amount);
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
        assertEq(vm.getNonce(deployer), 12, "twelve transactions");
        assertEq(vm.getNonce(stakingDeployer), 0, "the staking deployer sent nothing");
        address[11] memory made = [
            p.priorMath,
            p.marketSettlement,
            p.marketImpl,
            p.timelock,
            p.calendar,
            p.stockViews,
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

    /// @dev The treasury multisig, unless the manifest names another account. Nobody else can put money into the pool.
    function test_deploy_onlyTheDepositorCanFundThePool() public {
        address other = input.multisigs[0].at;
        input.depositor = other;
        HousePool pool = HousePool(script.deploy(input, deployer).pool);
        assertEq(pool.depositor(), other);
        MockUSDG(USDG).mint(other, 10e6);
        MockUSDG(USDG).mint(treasury, 10e6);
        vm.prank(treasury);
        vm.expectRevert(HousePool.NotDepositor.selector);
        pool.deposit(10e6, treasury, 0);
        vm.startPrank(other);
        MockUSDG(USDG).approve(address(pool), 10e6);
        pool.deposit(10e6, other, 0);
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
        all = string.concat(all, vm.toString(p.stockViews));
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
            0xa9123c502d6e368558713113080ca2c0868dad6c4808242b4b1d7b191f0185f1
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

    /// @dev One transaction more or less than planned, and nothing is sent.
    function test_refuses_anAddressThatDiffers() public {
        script.doNotCountTheCall();
        LaunchInput.Deployed memory p = LaunchInput.predict(deployer, stakingDeployer);
        vm.expectRevert(
            abi.encodeWithSelector(
                DeployMainnet.WrongAddress.selector,
                "ExchangeCalendar",
                vm.computeCreateAddress(deployer, 4),
                p.calendar
            )
        );
        script.deploy(input, deployer);
    }

    // ------------------------------------------------------------------ a deploy that goes on

    /// @dev scripts/test/e2e/deploy.test.ts cuts a real broadcast off at every nonce.
    function test_goesOn_onlyFromTheChainsNonce() public {
        vm.setNonce(deployer, 3);
        vm.expectRevert(abi.encodeWithSelector(DeployMainnet.StepMissing.selector, "PriorMath", _predicted().priorMath));
        script.deployFrom(input, 3);
        vm.etch(_predicted().priorMath, hex"00");
        vm.etch(_predicted().marketSettlement, hex"00");
        vm.expectRevert(abi.encodeWithSelector(LaunchChecks.DeployerUsed.selector, deployer, 3));
        script.deployFrom(input, 2);
    }

    function _predicted() internal view returns (LaunchInput.Deployed memory) {
        return LaunchInput.predict(deployer, stakingDeployer);
    }

    function test_goesOn_namesTheStepThatIsMissing() public {
        LaunchInput.Deployed memory d = script.deploy(input, deployer);
        script.deployFrom(input, 12); // nothing left to send: only the checks
        _missing(d.priorMath, "PriorMath");
        _missing(d.marketSettlement, "MarketSettlement");
        _missing(d.marketImpl, "LMSRMarket");
        _missing(d.timelock, "Timelock");
        _missing(d.calendar, "ExchangeCalendar");
        _missing(d.stockViews, "StockViews");
        _missing(d.allowList, "StockTokenAllowList");
        _missing(d.pool, "HousePool");
        _missing(d.router, "FeeRouter");
        _missing(d.oracle, "SettlementOracle");
        _missing(d.factory, "MarketFactory");
        // Solady keeps the delay, negated, in this slot. Empty means never initialised.
        vm.store(d.timelock, bytes32(uint256(0x477f2812565c76a73f)), 0);
        vm.expectRevert(abi.encodeWithSelector(DeployMainnet.StepMissing.selector, "Timelock.initialize", d.timelock));
        script.deployFrom(input, 12);
    }

    function _missing(address at, string memory what) internal {
        bytes memory code = at.code;
        vm.etch(at, "");
        vm.expectRevert(abi.encodeWithSelector(DeployMainnet.StepMissing.selector, what, at));
        script.deployFrom(input, 12);
        vm.etch(at, code);
    }

    /// @dev Another manifest than the one of the opening transactions: what they stored does not fit, and nothing is sent.
    function test_goesOn_notWithOtherMultisigs() public {
        script.deploy(input, deployer);
        LaunchInput.Input memory i = input;
        i.multisigs[1].at = treasury;
        _wrong("factory: guardian");
        script.deployFrom(i, 12);
        i = input;
        i.multisigs[2].at = guardian;
        _wrong("router: treasury");
        script.deployFrom(i, 12);
        i = input;
        i.multisigs[0].at = treasury;
        _wrong("timelock: proposer");
        script.deployFrom(i, 12);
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

    function test_refuses_depositorThatIsNoCheckedMultisig() public {
        address[3] memory wrong = [deployer, makeAddr("somebody"), USDG];
        for (uint256 k; k < wrong.length; ++k) {
            input.depositor = wrong[k];
            vm.expectRevert(abi.encodeWithSelector(LaunchChecks.DepositorNotChecked.selector, wrong[k]));
            script.deploy(input, deployer);
        }
    }

    function test_refuses_usedMultisig() public {
        for (uint256 k; k < input.multisigs.length; ++k) {
            LaunchInput.Multisig memory m = input.multisigs[k];
            _setSafeNonce(m.at, 1);
            vm.expectRevert(abi.encodeWithSelector(LaunchChecks.MultisigUsed.selector, m.role, 1));
            script.deploy(input, deployer);
            _setSafeNonce(m.at, 0);
        }
    }

    function _asOwner() internal returns (ISafeSetup) {
        vm.prank(owner);
        return ISafeSetup(owner);
    }

    function test_refuses_otherOwners() public {
        address[] memory signers = input.multisigs[0].owners;
        uint256 before = vm.snapshotState();
        _asOwner().swapOwner(signers[3], signers[4], makeAddr("somebody else"));
        _refusesOwners();
        vm.revertToState(before);
        before = vm.snapshotState();
        _asOwner().addOwnerWithThreshold(makeAddr("one more"), 3);
        _refusesOwners();
        vm.revertToState(before);
        _asOwner().removeOwner(signers[3], signers[4], 3); // the last one, so that all others are in both lists
        _refusesOwners();
        // One twice, as no Safe would answer.
        signers[4] = signers[3];
        vm.mockCall(owner, abi.encodeWithSignature("getOwners()"), abi.encode(signers));
        _refusesOwners();
    }

    function _refusesOwners() internal {
        vm.expectRevert(abi.encodeWithSelector(LaunchChecks.MultisigOwnersDiffer.selector, "owner"));
        script.deploy(input, deployer);
    }

    /// @dev A Safe lists its owners in its own order.
    function test_accepts_ownersInAnotherOrder() public {
        address[] storage signers = input.multisigs[1].owners;
        (signers[0], signers[3]) = (signers[3], signers[0]);
        script.deploy(input, deployer);
    }

    function test_refuses_otherThreshold() public {
        vm.prank(guardian);
        ISafeSetup(guardian).changeThreshold(1);
        vm.expectRevert(abi.encodeWithSelector(LaunchChecks.MultisigThresholdDiffers.selector, "guardian", 1));
        script.deploy(input, deployer);
    }

    function test_refuses_sharedSigner() public {
        address shared = input.multisigs[0].owners[2];
        address[] storage signers = input.multisigs[1].owners;
        vm.prank(guardian);
        ISafeSetup(guardian).swapOwner(signers[2], signers[3], shared);
        signers[3] = shared;
        vm.expectRevert(abi.encodeWithSelector(LaunchChecks.SharedSigner.selector, shared));
        script.deploy(input, deployer);
    }

    function _refusesSafe(string memory reason) internal {
        vm.expectRevert(abi.encodeWithSelector(LaunchChecks.MultisigNotPlain.selector, "owner", reason));
        script.deploy(input, deployer);
    }

    function test_refuses_multisigThatIsNoSafe() public {
        bytes memory code = owner.code;
        vm.etch(owner, bytes.concat(code, hex"00"));
        _refusesSafe("its code is not that of a Safe proxy");
        vm.etch(owner, code);

        address other = makeAddr("another implementation");
        vm.etch(other, SAFE_L2_141.code);
        vm.store(owner, 0, bytes32(uint256(uint160(other)))); // the right code at another address
        _refusesSafe("its implementation is not a known Safe");
        vm.store(owner, 0, bytes32(uint256(uint160(SAFE_L2_141))));
        vm.etch(SAFE_L2_141, bytes.concat(SAFE_L2_141.code, hex"00"));
        _refusesSafe("its implementation is not a known Safe");
    }

    function test_refuses_safeWithAModule() public {
        _asOwner().enableModule(makeAddr("module"));
        _refusesSafe("it has a module");
    }

    function test_refuses_safeWithAGuard() public {
        vm.store(owner, keccak256("guard_manager.guard.address"), bytes32(uint256(uint160(makeAddr("guard")))));
        _refusesSafe("it has a guard");
        vm.store(owner, keccak256("guard_manager.guard.address"), 0);
        // Version 1.5.0 has a second one, for modules.
        assertEq(
            keccak256("module_manager.module_guard.address"),
            0xb104e0b93118902c651344349b610029d694cfdec91c589c91ebafbcd0289947
        );
        vm.store(owner, keccak256("module_manager.module_guard.address"), bytes32(uint256(1)));
        _refusesSafe("it has a module guard");
    }

    /// @dev The Safe passes an unknown call on to its handler, as the caller. With the timelock as its handler, whose address
    ///      is known before the deploy, anybody could propose through the owner multisig.
    function test_refuses_safeWithAnUnknownHandler() public {
        address timelock = LaunchInput.predict(deployer, stakingDeployer).timelock;
        _asOwner().setFallbackHandler(timelock);
        _refusesSafe("it has an unknown fallback handler");
        vm.etch(HANDLER_130, "");
        _asOwner().setFallbackHandler(HANDLER_130);
        _refusesSafe("it has an unknown fallback handler");
    }

    /// @dev The version that Safe's app takes by default.
    function test_accepts_version150() public {
        string memory code = vm.readFile("test/fixtures/safe.runtime.json");
        vm.etch(SAFE_L2_150, vm.parseJsonBytes(code, ".safeL2_150"));
        vm.etch(HANDLER_150, vm.parseJsonBytes(code, ".handler150"));
        for (uint256 k; k < input.multisigs.length; ++k) {
            address at = input.multisigs[k].at;
            vm.etch(at, vm.parseJsonBytes(code, ".proxy150"));
            vm.store(at, 0, bytes32(uint256(uint160(SAFE_L2_150))));
            vm.prank(at);
            ISafeSetup(at).setFallbackHandler(HANDLER_150);
        }
        script.deploy(input, deployer);
    }

    function test_accepts_version130_andNoHandler() public {
        _asOwner().setFallbackHandler(address(0));
        vm.etch(guardian, vm.parseJsonBytes(vm.readFile("test/fixtures/safe.runtime.json"), ".proxy130"));
        vm.store(guardian, 0, bytes32(uint256(uint160(SAFE_L2_130))));
        vm.prank(guardian);
        ISafeSetup(guardian).setFallbackHandler(HANDLER_130);
        script.deploy(input, deployer);
    }

    /// @dev The number of multisigs is the manifest's: one more is checked like the others.
    function test_checks_anOptionalMultisig() public {
        address seed = _multisig("seed", 3, 2);
        _setSafeNonce(seed, 7);
        vm.expectRevert(abi.encodeWithSelector(LaunchChecks.MultisigUsed.selector, "seed", 7));
        script.deploy(input, deployer);
        _setSafeNonce(seed, 0);
        script.deploy(input, deployer);
    }

    // ------------------------------------------------------------------ refusals: outside contracts

    function test_refuses_otherCode() public {
        _refusesCode("USDC", USDG);
        _refusesCode("Permit2", PERMIT2);
        _refusesCode("oracle registry", REGISTRY);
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
        MockProxy f = new MockProxy(18, "Coinbase PLTR");
        f.push(1e18, block.timestamp);
        _pltrFeed(address(f));
        _refusesFeed("it does not have 8 decimals");
    }

    function test_refuses_feedOfAnotherTicker() public {
        _pltrFeed(address(feeds[0]));
        _refusesFeed("its description does not name the ticker");
    }

    function test_accepts_theOtherDescription() public {
        MockProxy f = new MockProxy(8, "Coinbase PLTR / USD");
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
        MockProxy f = new MockProxy(8, "Coinbase PLTR");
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
        CountingToken token = new CountingToken(makeAddr("holder"));
        _clsr(address(token));
        script.deploy(input, deployer);
        assertEq(token.balanceOf(makeAddr("holder")), 1e27);
        assertEq(token.moves(), 0, "the state in which it was tried is dropped");
        assertEq(vm.getNonce(deployer), 12, "the check sent nothing");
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
        input.signed.bountyBps = 700;
        _wrong("fee split: bounties");
        script.deploy(input, deployer);
        vm.revertToState(before);

        before = vm.snapshotState();
        input.signed.treasuryBps = 1_500;
        _wrong("fee split: treasury");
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
        _link(d, d.stockViews, "FACTORY()", "stock views: B20 factory");
        _link(d, d.stockViews, "timelock()", "stock views: timelock");
        _link(d, d.stockViews, "registry()", "stock views: oracle registry");
        _link(d, d.allowList, "BEACON()", "allow list: beacon");
        _link(d, d.allowList, "PROXY_CODEHASH()", "allow list: proxy code hash");
        _link(d, d.allowList, "timelock()", "allow list: timelock");
        _link(d, d.pool, "USDG()", "pool: USDG");
        _link(d, d.pool, "router()", "pool: router");
        _link(d, d.pool, "factory()", "pool: factory");
        _link(d, d.pool, "timelock()", "pool: timelock");
        _link(d, d.pool, "depositor()", "pool: depositor");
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

    /// @dev The views come after the deploy, by calls of anybody. Each stands where it was predicted and names its token.
    function test_views_standAtThePredictedAddresses_andEachWrongValueIsNamed() public {
        LaunchInput.Deployed memory d = script.deploy(input, deployer);
        _wrong("view of NVDA");
        script.checkViews(input, d);
        address[2] memory views;
        for (uint256 k; k < 2; ++k) {
            address want = script.viewOf(input, d, input.assets[k].token);
            assertEq(want.code.length, 0);
            views[k] = StockViews(d.stockViews).create(input.assets[k].token);
            assertEq(views[k], want);
        }
        script.checkViews(input, d);
        _view(d, d.stockViews, "viewOf(address,address)", "view of NVDA");
        _view(d, views[0], "token()", "view of NVDA: token");
        _view(d, views[1], "token()", "view of PLTR: token");
        _view(d, views[1], "registry()", "view of PLTR: registry");
        vm.etch(views[1], hex"00");
        _wrong("view of PLTR: code");
        script.checkViews(input, d);
    }

    function _view(LaunchInput.Deployed memory d, address at, string memory getter, string memory what) internal {
        vm.mockCall(at, abi.encodeWithSignature(getter), abi.encode(address(0xBAD)));
        _wrong(what);
        script.checkViews(input, d);
        vm.clearMockedCalls();
    }

    /// @dev A registry without code stops the deploy itself.
    function test_deploy_refusesARegistryWithoutCode() public {
        vm.etch(REGISTRY, "");
        input.oracleRegistry.codehash = REGISTRY.codehash;
        vm.expectRevert(abi.encodeWithSelector(StockViews.RegistryWithoutCode.selector, REGISTRY));
        script.deploy(input, deployer);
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
        i = input;
        i.depositor = stakingDeployer;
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

        address view_ = StockViews(d.stockViews).create(input.assets[1].token);
        before = vm.snapshotState();
        vm.prank(d.timelock);
        IStockTokenAllowList(d.allowList)
            .setAsset(
                view_,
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
        assertEq(second.check(input), staking); // once it is there, it can be checked again
        _clsr(address(new ClsrToken(1e27, makeAddr("holder"))));
        _wrong("staking: token");
        second.check(input);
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
        vm.chainId(8453);

        script.deploy(input, deployer);
        _wrong("staking: it is there");
        second.check(input);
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
