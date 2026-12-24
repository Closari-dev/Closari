// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {IMarketFactory} from "../src/interfaces/IMarketFactory.sol";
import {ISettlementOracle} from "../src/interfaces/ISettlementOracle.sol";
import {ListingRuns} from "./utils/ListingRuns.sol";

/// @notice A share split moves the share price and the token's multiplier by opposite factors, so the token price does
///         not move, and neither may the listing reference (Chainlink settlement spec §8, C32). Real pool, router,
///         markets and oracle: the same prices and the same trades must end the same with a split and without one.
contract SplitReferenceTest is ListingRuns {
    int64 internal constant MON_PRICE = NVDA_PRICE + 50_000_000; // $188.62
    int64 internal constant TUE_PRICE = NVDA_PRICE - 70_000_000; // $187.42

    struct Run {
        ISettlementOracle.VoidReason split; // the split day's void
        ISettlementOracle.VoidReason[2] dayVoid; // D+1 and D+2, like every array here
        int64[2] ref;
        uint80[2] refRound;
        bytes32 edges; // every strike and edge of both days
        int256 trader; // the trader's USDG over both days
        int256 pool; // the pool's USDG over both days
    }

    /// @dev D−1 = THU settles at $188.12. D = FRI is listed before the issuer stages a num:den split that takes
    ///      effect at its open. D+1 = MON and D+2 = TUE are listed as soon as the day before is swept, and the trader
    ///      buys NO on every market an hour before the open.
    function _run(uint256 num, uint256 den) internal returns (Run memory r) {
        usdg.mint(alice, 1_000_000e6);
        _finish(_listAt(THU, NVDA_PRICE), THU, THU_CLOSE, NVDA_PRICE);
        address[] memory mk = _list(FRI);
        uint256 next = nvda.uiMultiplier() * num / den;
        nvda.schedule(next, FRI_OPEN);
        vm.warp(FRI_OPEN);
        nvda.setMultiplier(next);
        _finish(mk, FRI, FRI_CLOSE, NVDA_PRICE);
        r.split = so.closeResult(address(nvda), FRI).dayVoid;

        r.trader = -int256(usdg.balanceOf(alice));
        r.pool = -int256(usdg.balanceOf(address(hp)));
        uint32[2] memory d = [MON, TUE];
        uint64[2] memory close = [MON_CLOSE, TUE_CLOSE];
        int64[2] memory price = [MON_PRICE, TUE_PRICE];
        for (uint256 i; i < 2; ++i) {
            mk = _list(d[i]);
            IMarketFactory.DayInfo memory info = factory.dayInfo(address(nvda), d[i]);
            (r.ref[i], r.refRound[i]) = (info.refPrice8, info.refRoundId);
            vm.warp(info.openTs - 1 hours);
            r.edges = keccak256(abi.encode(r.edges, _buyAll(mk, false)));
            _finish(mk, d[i], close[i], price[i]);
            r.dayVoid[i] = so.closeResult(address(nvda), d[i]).dayVoid;
        }
        r.trader += int256(usdg.balanceOf(alice));
        r.pool += int256(usdg.balanceOf(address(hp)));
    }

    /// The final review of M8s found that a split used to list the next two days at N times the token price: every
    /// strike was out of reach, a correct price voided the day, and NO bought early on every market took the pool's
    /// budgets.
    function test_split_sameReferenceStrikesAndResultAsWithoutOne() public {
        uint256 snap = vm.snapshotState();
        Run memory plain = _run(1, 1);
        assertEq(uint8(plain.split), uint8(ISettlementOracle.VoidReason.NONE), "no split: no void");
        assertEq(plain.ref[0], NVDA_PRICE);
        assertEq(plain.ref[1], MON_PRICE);
        assertLt(plain.trader, -int256(_scaled(1_000)), "NO on every market loses on the right strikes");

        uint256[2][3] memory split = [[uint256(10), 1], [uint256(3), 2], [uint256(1), 2]];
        for (uint256 i; i < split.length; ++i) {
            vm.revertToState(snap);
            string memory name = string.concat(vm.toString(split[i][0]), ":", vm.toString(split[i][1]), " ");
            Run memory s = _run(split[i][0], split[i][1]);
            assertEq(uint8(s.split), uint8(ISettlementOracle.VoidReason.CORP_ACTION), string.concat(name, "split day"));
            for (uint256 j; j < 2; ++j) {
                assertEq(s.ref[j], plain.ref[j], string.concat(name, "reference"));
                assertEq(uint8(s.dayVoid[j]), uint8(plain.dayVoid[j]), string.concat(name, "day void"));
            }
            assertEq(s.refRound[0], plain.refRound[0], string.concat(name, "D+1 reference round"));
            assertEq(s.refRound[1], plain.refRound[1], string.concat(name, "D+2 reference round"));
            assertEq(s.edges, plain.edges, string.concat(name, "strikes"));
            assertEq(s.trader, plain.trader, string.concat(name, "trader"));
            assertEq(s.pool, plain.pool, string.concat(name, "pool"));
        }
    }
}

/// @notice The same with markets of 4 USDG and a pool of 100.
contract SplitReferenceSmallTest is SplitReferenceTest {
    constructor() {
        (BUDGET, SEED, MAX_BUDGET_BPS) = (4e6, 100e6, 500);
    }
}
