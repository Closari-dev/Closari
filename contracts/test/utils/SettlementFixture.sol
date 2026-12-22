// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {LMSRMarket} from "../../src/LMSRMarket.sol";
import {SettlementOracle} from "../../src/SettlementOracle.sol";
import {ISettlementOracle} from "../../src/interfaces/ISettlementOracle.sol";
import {MockUSDG} from "../mocks/MockUSDG.sol";
import {Fixture} from "./Fixture.sol";

/// @notice The factory with the real LMSRMarket and the real SettlementOracle on the fixture's MockProxy feed. After
///         `_listFri` the feed holds phase-1 rounds 1 (THU_OPEN − 3 h) and 2 (FRI_OPEN − 3 h).
abstract contract SettlementFixture is Fixture {
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    uint64 internal constant FC = FRI_CLOSE;
    uint64 internal constant FO = FRI_OPEN;
    /// @dev The earliest second in which FRI can settle: SETTLE_DELAY (300 s) has passed since the bell (spec C31).
    uint64 internal constant FS = FC + 301;

    MockUSDG internal usdg;
    SettlementOracle internal so;
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal keeper = makeAddr("keeper");

    function _impl() internal virtual override returns (address) {
        usdg = new MockUSDG();
        return address(new LMSRMarket(address(usdg), PERMIT2));
    }

    function _deployOracle(address predictedFactory) internal virtual override returns (address) {
        so = new SettlementOracle(predictedFactory, routerAddr, timelock);
        return address(so);
    }

    function setUp() public virtual override {
        super.setUp();
        vm.prank(timelock);
        so.setBounties(2e6, 1e6);
    }

    /// @dev True when the pool moves each budget into its market at listing (the real M7 pool). The mocks do not.
    function _poolFundsMarkets() internal pure virtual returns (bool) {
        return false;
    }

    /// @dev Lists FRI from a round written now (FRI_OPEN − 3 h) and funds it (`_fund`).
    function _listAndFund() internal returns (address[] memory markets) {
        markets = _fund(_listFri());
    }

    /// @dev A feed whose last round is `answer` written at `at` (before FRI_OPEN − 3 h), then FRI listed from that
    ///      round (the bootstrap reference) and funded. With no later round, it is also FRI's close round.
    function _listAndFundFromRoundAt(int256 answer, uint256 at) internal returns (uint80 rid) {
        vm.warp(at);
        rid = feed.push(answer, at);
        vm.warp(FRI_OPEN - 3 hours);
        _fund(_list(FRI));
    }

    /// @dev Mints each budget into its market unless the pool already sent it, funds alice and bob.
    function _fund(address[] memory markets) internal returns (address[] memory) {
        address[2] memory who = [alice, bob];
        for (uint256 j; j < 2; ++j) {
            usdg.mint(who[j], 1_000_000e6);
        }
        bool poolFunds = _poolFundsMarkets();
        for (uint256 i; i < markets.length; ++i) {
            if (markets[i] == address(0)) continue;
            if (!poolFunds) usdg.mint(markets[i], LMSRMarket(markets[i]).config().budget);
            for (uint256 j; j < 2; ++j) {
                vm.prank(who[j]);
                usdg.approve(markets[i], type(uint256).max);
            }
        }
        return markets;
    }

    /// @dev The next round of the feed's current phase, written with `updatedAt` (a test may stamp any time).
    function _roundAt(int256 answer, uint256 updatedAt) internal returns (uint80) {
        return feed.push(answer, updatedAt);
    }

    function _settleAs(address who, uint80 rid) internal {
        vm.prank(who);
        so.settleClose(address(nvda), FRI, rid);
    }

    function _settle(uint80 rid) internal {
        _settleAs(keeper, rid);
    }

    /// @dev A round at `s` one minute before the bell, settled by the keeper as soon as settlement opens.
    function _closeAt(int256 s) internal returns (uint80 rid) {
        rid = _roundAt(s, FC - 60);
        if (block.timestamp < FS) vm.warp(FS);
        _settle(rid);
    }

    function _close() internal view returns (ISettlementOracle.CloseResult memory) {
        return so.closeResult(address(nvda), FRI);
    }
}
