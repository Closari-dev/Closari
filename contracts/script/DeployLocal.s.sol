// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {ClsrStaking} from "../src/ClsrStaking.sol";
import {ClsrToken} from "../src/ClsrToken.sol";
import {ExchangeCalendar} from "../src/ExchangeCalendar.sol";
import {FeeRouter} from "../src/FeeRouter.sol";
import {HousePool} from "../src/HousePool.sol";
import {LMSRMarket} from "../src/LMSRMarket.sol";
import {MarketFactory} from "../src/MarketFactory.sol";
import {SettlementOracle} from "../src/SettlementOracle.sol";
import {StockTokenAllowList} from "../src/StockTokenAllowList.sol";
import {IExchangeCalendar} from "../src/interfaces/IExchangeCalendar.sol";
import {IStockTokenAllowList} from "../src/interfaces/IStockTokenAllowList.sol";
import {IUSDG} from "../src/interfaces/external/IUSDG.sol";
import {MockBeacon} from "../test/mocks/MockBeacon.sol";
import {MockProxy} from "../test/mocks/MockProxy.sol";
import {MockStockToken} from "../test/mocks/MockStockToken.sol";
import {MockUSDG} from "../test/mocks/MockUSDG.sol";
import {Script, console2} from "forge-std/Script.sol";
import {ERC7821} from "solady/accounts/ERC7821.sol";
import {Timelock} from "solady/accounts/Timelock.sol";

/// @notice End-to-end on anvil (31337) or an anvil fork of 4663. Deploys the real LMSRMarket implementation,
///         SettlementOracle, HousePool, FeeRouter, ClsrToken and ClsrStaking; mocks only for the stock token, beacon
///         and Chainlink feeds (MockProxy, phased like the 4663 proxies) (and USDG on 31337; a 4663 fork uses the real
///         USDG and seeds the pool only if the deployer holds the seed).
///         An anvil fork and the live chain 4663 share the chain id, so the chain id cannot tell them apart. The
///         guards are the CLOSARI_LOCAL_DEPLOY=true flag plus an `anvil_nodeInfo` RPC probe that only anvil answers.
///         The hardcoded keys are anvil's PUBLIC test keys: never fund them on a live chain.
///         CLOSARI_LOCAL_PROFILE=launch deploys with the launch settings (infra/launch/manifest.example.json): one
///         market a stock on the price at listing, 3 USDG a market, fees 25 / 250 bps, limits 500 / 2,000 / 25,
///         bounties of 0.02 and 0.01 USDG, each launch stock's own volatility, a pool of 100 USDG that
///         takes deposits from everybody up to 10,000, and a timelock that ends with one hour.
contract DeployLocal is Script {
    bytes32 constant MODE = 0x0100000000007821000100000000000000000000000000000000000000000000;
    // anvil default accounts 0, 1, 2 (public test keys)
    uint256 constant DEPLOYER_PK = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;
    uint256 constant MULTISIG_PK = 0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d;
    address constant GUARDIAN = 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC;
    address constant BEACON_4663 = 0xe10b6f6B275de231345c20D14Ab812db62151b00;
    address constant USDG_4663 = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168; // M1 chain facts (chain-probe.ts)
    address constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3; // canonical, same on every chain
    uint256 constant POOL_SEED = 300_000e6; // 2,000 USDG budgets at 0.75% need 266,667 USDG
    uint256 constant CLSR_SUPPLY = 1_000_000_000e18; // a local figure: the real supply is a deploy-time decision
    uint96 constant BUDGET = 2_000e6;
    uint256 constant LAUNCH_POOL_SEED = 100e6;
    uint96 constant LAUNCH_BUDGET = 3e6;
    uint256 constant LAUNCH_DEPOSIT_CAP = 10_000e6;
    uint256 constant LAUNCH_DELAY = 3_600;
    uint96 constant LAUNCH_CLOSE_BOUNTY = 20_000; // 0.02 USDG
    uint96 constant LAUNCH_BATCH_BOUNTY = 10_000;
    uint96 constant LAUNCH_LISTING_BOUNTY = 10_000;

    bool internal launch;
    uint96 internal budget = BUDGET;
    uint256 internal poolSeed = POOL_SEED;

    struct Deployed {
        Timelock timelock;
        ClsrToken clsr;
        ClsrStaking staking;
        ExchangeCalendar calendar;
        StockTokenAllowList allowList;
        HousePool pool;
        FeeRouter router;
        MarketFactory factory;
        SettlementOracle oracle;
        address nvda;
        address usdg;
    }

    function run() external returns (Deployed memory dep) {
        require(vm.envOr("CLOSARI_LOCAL_DEPLOY", false), "DeployLocal: set CLOSARI_LOCAL_DEPLOY=true (mocks only)");
        require(block.chainid == 31337 || block.chainid == 4663, "DeployLocal: anvil or anvil --fork-url 4663 only");
        try vm.rpc("anvil_nodeInfo", "[]") returns (bytes memory) {}
        catch {
            revert("DeployLocal: RPC is not an anvil node (refusing a live chain)");
        }
        _readProfile();
        address deployer = vm.addr(DEPLOYER_PK);
        address multisig = vm.addr(MULTISIG_PK);

        vm.startBroadcast(DEPLOYER_PK);
        dep = _deploy(deployer, multisig);
        vm.stopBroadcast();

        vm.startBroadcast(MULTISIG_PK);
        _seed(dep);
        vm.stopBroadcast();

        _checkWiring(dep, deployer, multisig);
        _log(dep);
        if (!_seedPool(dep, deployer)) {
            console2.log("pool not seeded (the deployer holds less USDG than the seed): listing skipped");
            return dep;
        }

        uint32 dayId = _nextListableDay(dep.calendar);
        vm.startBroadcast(DEPLOYER_PK);
        address[] memory markets = dep.factory.listDay(dep.nvda, dayId); // the reference: the feed's round
        vm.stopBroadcast();

        require(markets.length == (launch ? 1 : 7), "markets per day");
        uint256 funded;
        for (uint256 i; i < markets.length; ++i) {
            if (markets[i] == address(0)) continue; // skipped by the factory
            require(IUSDG(dep.usdg).balanceOf(markets[i]) == budget, "the pool funded the market");
            ++funded;
        }
        require(funded != 0, "no market listed");
        require(dep.pool.reserved() == funded * uint256(budget), "pool reserved the budgets");
        console2.log("listed NVDA dayId", dayId, "funded markets", funded);

        if (block.chainid == 31337) _smokeTrade(dep, deployer, markets);
    }

    /// @dev Unknown names stop the deploy: a typing error must not deploy the usual settings.
    function _readProfile() internal {
        string memory name = vm.envOr("CLOSARI_LOCAL_PROFILE", string(""));
        if (bytes(name).length == 0) return;
        require(keccak256(bytes(name)) == keccak256("launch"), "DeployLocal: unknown CLOSARI_LOCAL_PROFILE");
        (launch, budget, poolSeed) = (true, LAUNCH_BUDGET, LAUNCH_POOL_SEED);
    }

    /// @dev Local chain only: buy 10 shares (1 in the launch profile's small market) and sell half on market 0; the
    ///      trade marks the pool.
    function _smokeTrade(Deployed memory dep, address deployer, address[] memory markets) internal {
        MockUSDG usdg = MockUSDG(dep.usdg);
        LMSRMarket m0 = LMSRMarket(markets[0]);
        uint256 sh = launch ? 1e6 : 10e6;
        vm.startBroadcast(DEPLOYER_PK);
        usdg.mint(deployer, 1_000e6);
        usdg.approve(address(m0), type(uint256).max);
        m0.buy(1, sh, type(uint256).max, type(uint64).max, address(0));
        m0.sell(1, sh / 2, 0, type(uint64).max, address(0));
        vm.stopBroadcast();
        require(m0.shares(deployer, 1) == sh / 2, "smoke trade");
        require(dep.pool.tradedLiveMarkets() == 1, "the trade marked the pool");
        console2.log("smoke trade ok, market0 cash", m0.cash());
    }

    function _deploy(address deployer, address multisig) internal returns (Deployed memory dep) {
        address[] memory roles = new address[](1);
        roles[0] = multisig;
        dep.timelock = new Timelock();
        dep.timelock.initialize(0, address(0), roles, roles, roles); // local: no delay; production: 48 h
        dep.clsr = new ClsrToken(CLSR_SUPPLY, multisig); // the distribution multisig receives the whole supply
        dep.staking = new ClsrStaking(address(dep.clsr), address(dep.timelock));

        address beacon;
        bytes32 codehash;
        if (block.chainid == 4663) {
            beacon = BEACON_4663;
            dep.nvda = _cfgAddress(".assets.NVDA.token");
            codehash = dep.nvda.codehash;
            dep.usdg = vm.keyExistsJson(_cfg(), ".usdg") ? _cfgAddress(".usdg") : USDG_4663;
        } else {
            beacon = address(new MockBeacon(address(0x1111)));
            dep.nvda = address(new MockStockToken(1e18));
            codehash = dep.nvda.codehash;
            dep.usdg = address(new MockUSDG());
        }
        address impl = address(new LMSRMarket(dep.usdg, PERMIT2));
        _deployCore(dep, deployer, multisig, beacon, codehash, impl);
    }

    /// @dev Calendar, allow-list, pool, router, oracle, factory at nonces n .. n + 5 (M7 spec §8). The calendar, pool,
    ///      router and oracle take the predicted factory; the pool takes the predicted router; the router takes the
    ///      predicted oracle. No other transaction may run between the nonce read and the factory.
    function _deployCore(
        Deployed memory dep,
        address deployer,
        address multisig,
        address beacon,
        bytes32 codehash,
        address impl
    ) internal {
        uint256 n = vm.getNonce(deployer);
        address predRouter = vm.computeCreateAddress(deployer, n + 3);
        address predOracle = vm.computeCreateAddress(deployer, n + 4);
        address predFactory = vm.computeCreateAddress(deployer, n + 5);
        dep.calendar = new ExchangeCalendar(address(dep.timelock), predFactory);
        dep.allowList = new StockTokenAllowList(beacon, codehash, address(dep.timelock));
        dep.pool = new HousePool(dep.usdg, predRouter, predFactory, address(dep.timelock), deployer);
        dep.router =
            new FeeRouter(dep.usdg, address(dep.pool), predFactory, predOracle, address(dep.timelock), multisig);
        dep.oracle = new SettlementOracle(predFactory, address(dep.router), address(dep.timelock));
        dep.factory = new MarketFactory(_factoryParams(dep, impl));
        require(address(dep.router) == predRouter, "router address prediction");
        require(address(dep.oracle) == predOracle, "oracle address prediction");
        require(address(dep.factory) == predFactory, "factory address prediction");
    }

    function _factoryParams(Deployed memory dep, address impl) internal pure returns (MarketFactory.Params memory p) {
        p.calendar = address(dep.calendar);
        p.allowList = address(dep.allowList);
        p.pool = address(dep.pool);
        p.oracle = address(dep.oracle);
        p.router = address(dep.router);
        p.staking = address(dep.staking);
        p.marketImpl = impl;
        p.timelock = address(dep.timelock);
        p.guardian = GUARDIAN;
    }

    /// @dev Calendar (all vector sessions), assets, oracle bounties and staking tiers, all through the timelock.
    function _seed(Deployed memory dep) internal {
        string memory cal = vm.readFile(string.concat(vm.projectRoot(), "/test/vectors/calendar.json"));
        uint256[] memory d = vm.parseJsonUintArray(cal, ".dayIds");
        uint256[] memory o = vm.parseJsonUintArray(cal, ".openTs");
        uint256[] memory c = vm.parseJsonUintArray(cal, ".closeTs");
        uint32[] memory ds = new uint32[](d.length);
        IExchangeCalendar.Session[] memory ss = new IExchangeCalendar.Session[](d.length);
        for (uint256 i; i < d.length; ++i) {
            ds[i] = uint32(d[i]);
            ss[i] = IExchangeCalendar.Session(uint64(o[i]), uint64(c[i]));
        }
        _viaTimelock(
            dep.timelock, address(dep.calendar), abi.encodeCall(ExchangeCalendar.setSessions, (ds, ss)), "calendar"
        );

        if (block.chainid == 4663) {
            string[] memory tickers = vm.parseJsonStringArray(_cfg(), ".tickers");
            for (uint256 i; i < tickers.length; ++i) {
                string memory p = string.concat(".assets.", tickers[i]);
                _setAsset(
                    dep, _cfgAddress(string.concat(p, ".token")), _cfgAddress(string.concat(p, ".clFeed")), tickers[i]
                );
            }
        } else {
            _setAsset(dep, dep.nvda, _mockFeed("NVDA", _startPrice8("NVDA", 18_812_000_000)), "NVDA");
            _extraLocalTokens(dep);
        }

        (uint96 closeBounty, uint96 batchBounty) = _bounties();
        _viaTimelock(
            dep.timelock,
            address(dep.oracle),
            abi.encodeCall(SettlementOracle.setBounties, (closeBounty, batchBounty)),
            "bounties"
        );
        uint256[3] memory tiers = [uint256(1_000e18), 10_000e18, 100_000e18];
        _viaTimelock(dep.timelock, address(dep.staking), abi.encodeCall(ClsrStaking.setTiers, (tiers)), "tiers");
        if (launch) _launchSettings(dep);
    }

    function _bounties() internal view returns (uint96 closeBounty, uint96 batchBounty) {
        return launch ? (LAUNCH_CLOSE_BOUNTY, LAUNCH_BATCH_BOUNTY) : (uint96(2e6), uint96(1e6));
    }

    /// @dev What the launch manifest changes. The delay comes last: every later change waits for it.
    function _launchSettings(Deployed memory dep) internal {
        address factory = address(dep.factory);
        _viaTimelock(
            dep.timelock,
            factory,
            abi.encodeCall(MarketFactory.setTemplate, (new int16[](1), new int16[](0))), // one strike, at the price
            "launch template"
        );
        _viaTimelock(
            dep.timelock,
            factory,
            abi.encodeCall(MarketFactory.setListingBounty, (LAUNCH_LISTING_BOUNTY)),
            "launch listing bounty"
        );
        _viaTimelock(dep.timelock, factory, abi.encodeCall(MarketFactory.setFees, (25, 250)), "launch fees");
        _viaTimelock(
            dep.timelock, address(dep.pool), abi.encodeCall(HousePool.setLimits, (500, 2_000, 25)), "launch limits"
        );
        _viaTimelock(
            dep.timelock,
            address(dep.pool),
            abi.encodeCall(HousePool.setDepositCap, (LAUNCH_DEPOSIT_CAP)),
            "launch deposit cap"
        );
        _viaTimelock(
            dep.timelock, address(dep.timelock), abi.encodeCall(Timelock.setMinDelay, (LAUNCH_DELAY)), "launch delay"
        );
    }

    /// @dev The first deposit (1,000 dead shares). On 31337 the deployer mints mock USDG; on a 4663 fork it must
    ///      already hold the seed. Returns false (and deposits nothing) when it does not.
    function _seedPool(Deployed memory dep, address deployer) internal returns (bool funded) {
        vm.startBroadcast(DEPLOYER_PK);
        if (block.chainid == 31337) MockUSDG(dep.usdg).mint(deployer, poolSeed);
        funded = IUSDG(dep.usdg).balanceOf(deployer) >= poolSeed;
        if (funded) {
            IUSDG(dep.usdg).approve(address(dep.pool), poolSeed);
            dep.pool.deposit(poolSeed, deployer, 0);
        }
        vm.stopBroadcast();
        if (funded) {
            require(dep.pool.totalSupply() == poolSeed && dep.pool.freeCash() == poolSeed, "pool seeded");
        }
    }

    /// @dev Post-deploy assertions: every link, the brief's "deployer has no roles", supply, tiers and bounties.
    function _checkWiring(Deployed memory dep, address deployer, address multisig) internal view {
        for (uint256 role; role <= 3; ++role) {
            require(!dep.timelock.hasRole(deployer, role), "deployer holds a timelock role");
        }
        require(dep.factory.timelock() == address(dep.timelock), "factory timelock");
        require(dep.factory.guardian() == GUARDIAN, "factory guardian");
        require(address(dep.calendar.factory()) == address(dep.factory), "calendar factory link");
        require(address(dep.factory.oracle()) == address(dep.oracle), "factory oracle");
        require(address(dep.oracle.factory()) == address(dep.factory), "oracle factory");
        require(address(dep.factory.pool()) == address(dep.pool), "factory pool");
        require(address(dep.factory.router()) == address(dep.router), "factory router");
        require(dep.factory.staking() == address(dep.staking), "factory staking");
        require(dep.pool.factory() == address(dep.factory), "pool factory");
        require(dep.pool.router() == address(dep.router), "pool router");
        require(dep.pool.timelock() == address(dep.timelock), "pool timelock");
        require(dep.pool.depositor() == deployer, "pool depositor");
        require(dep.pool.depositCap() == (launch ? LAUNCH_DEPOSIT_CAP : 0), "deposit cap");
        require(address(dep.router.pool()) == address(dep.pool), "router pool");
        require(address(dep.router.factory()) == address(dep.factory), "router factory");
        require(dep.router.oracle() == address(dep.oracle), "router oracle");
        require(address(dep.oracle.router()) == address(dep.router), "oracle router");
        require(dep.router.treasury() == multisig, "treasury");
        require(dep.clsr.totalSupply() == CLSR_SUPPLY, "CLSR supply");
        require(dep.clsr.balanceOf(multisig) == CLSR_SUPPLY, "CLSR to the distribution multisig");
        require(dep.staking.tiers()[0] == 1_000e18, "staking tiers");
        (uint96 cb, uint96 bb) = dep.oracle.bounties();
        (uint96 closeBounty, uint96 batchBounty) = _bounties();
        require(cb == closeBounty && bb == batchBounty, "bounties set");
        require(dep.timelock.minDelay() == (launch ? LAUNCH_DELAY : 0), "timelock delay");
    }

    function _log(Deployed memory dep) internal pure {
        console2.log("timelock ", address(dep.timelock));
        console2.log("CLSR     ", address(dep.clsr));
        console2.log("staking  ", address(dep.staking));
        console2.log("calendar ", address(dep.calendar));
        console2.log("allowList", address(dep.allowList));
        console2.log("pool     ", address(dep.pool));
        console2.log("router   ", address(dep.router));
        console2.log("oracle   ", address(dep.oracle));
        console2.log("factory  ", address(dep.factory));
    }

    function _setAsset(Deployed memory dep, address token, address clFeed, string memory ticker) internal {
        IStockTokenAllowList.Asset memory a = IStockTokenAllowList.Asset({
            clFeed: clFeed,
            tickPrice8: 50_000_000,
            tieBandBps: 50,
            volBps: _volBps(ticker),
            budgetAbove: budget,
            budgetRange: budget,
            listed: true
        });
        _viaTimelock(
            dep.timelock, address(dep.allowList), abi.encodeCall(StockTokenAllowList.setAsset, (token, a)), ticker
        );
    }

    /// @dev 300 for every stock, or in the launch profile the stock's own from the configuration.
    function _volBps(string memory ticker) internal view returns (uint16) {
        string memory key = string.concat(".volBps.", ticker);
        if (!launch || !vm.keyExistsJson(_cfg(), key)) return 300;
        return uint16(vm.parseJsonUint(_cfg(), key));
    }

    /// @dev Local chain only (M4): CLOSARI_LOCAL_TOKENS="NVDA,TSLA,SPY" adds a mock stock token, a mock feed with one round at $100 and an
    ///      allow-list entry for every ticker after NVDA (which is always first and the only one listed here).
    ///      MockStockToken has no immutables, so each copy shares the genuine codehash.
    function _extraLocalTokens(Deployed memory dep) internal {
        string[] memory tickers = vm.split(vm.envOr("CLOSARI_LOCAL_TOKENS", string("NVDA")), ",");
        for (uint256 i; i < tickers.length; ++i) {
            if (keccak256(bytes(tickers[i])) == keccak256("NVDA")) continue;
            address token = address(new MockStockToken(1e18));
            _setAsset(dep, token, _mockFeed(tickers[i], _startPrice8(tickers[i], 10_000_000_000)), tickers[i]);
            console2.log(string.concat("token    ", tickers[i]), token);
        }
    }

    /// @dev Local chain only: CLOSARI_LOCAL_PRICE8_<T> (8 decimals) starts a feed at the real price of the moment. The
    ///      day listed here takes NVDA's as its reference, and voids if the close is not within a factor of 2 of it.
    function _startPrice8(string memory ticker, uint256 fallback8) internal view returns (int256) {
        uint256 price8 = vm.envOr(string.concat("CLOSARI_LOCAL_PRICE8_", ticker), fallback8);
        require(price8 != 0 && price8 <= uint256(uint64(type(int64).max)), "DeployLocal: start price out of range");
        return int256(price8);
    }

    /// @dev A local feed named "RH<T> / USD" with one round now, so the allow-list sees a live answer and the
    ///      listing a fresh one (Chainlink settlement spec §8). The keeper writes the later rounds on anvil.
    function _mockFeed(string memory ticker, int256 price8) internal returns (address) {
        MockProxy p = new MockProxy(8, string.concat("RH", ticker, " / USD"));
        p.push(price8, block.timestamp);
        return address(p);
    }

    function _viaTimelock(Timelock tl, address to, bytes memory data, string memory salt) internal {
        ERC7821.Call[] memory calls = new ERC7821.Call[](1);
        calls[0] = ERC7821.Call({to: to, value: 0, data: data});
        bytes memory exec = abi.encode(calls, abi.encode(bytes32(0), keccak256(bytes(salt))));
        tl.propose(MODE, exec, 0);
        tl.execute(MODE, exec);
    }

    /// @dev First day that listDay accepts now: has a session, now + 1 h < open (TooLate), and the previous
    ///      trading day's close has passed (TooEarly, interface change 2026-11-21).
    function _nextListableDay(ExchangeCalendar cal) internal view returns (uint32) {
        uint32 today = uint32(block.timestamp / 86_400);
        for (uint32 d = today; d < today + 10; ++d) {
            IExchangeCalendar.Session memory s = cal.session(d);
            if (s.closeTs == 0 || block.timestamp + 3_600 >= s.openTs) continue;
            uint32 prev = cal.prevTradingDay(d, 10);
            if (prev == 0 || cal.session(prev).closeTs <= block.timestamp) return d;
        }
        revert("no listable day in the next 10 days (now may be between an hour before an open and that day's close)");
    }

    function _cfg() internal view returns (string memory) {
        return vm.readFile(string.concat(vm.projectRoot(), "/config/assets.4663.json"));
    }

    function _cfgAddress(string memory key) internal view returns (address) {
        return vm.parseJsonAddress(_cfg(), key);
    }
}
