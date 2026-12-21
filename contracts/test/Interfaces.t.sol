// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {IClsrStaking} from "../src/interfaces/IClsrStaking.sol";
import {IExchangeCalendar} from "../src/interfaces/IExchangeCalendar.sol";
import {IFeeRouter} from "../src/interfaces/IFeeRouter.sol";
import {IHousePool} from "../src/interfaces/IHousePool.sol";
import {ILMSRMarket} from "../src/interfaces/ILMSRMarket.sol";
import {IMarketFactory} from "../src/interfaces/IMarketFactory.sol";
import {ISettlementOracle} from "../src/interfaces/ISettlementOracle.sol";
import {IStockTokenAllowList} from "../src/interfaces/IStockTokenAllowList.sol";
import {Test} from "forge-std/Test.sol";

contract InterfacesTest is Test {
    function test_selectorsMatchBrief() public pure {
        assertEq(IMarketFactory.setFees.selector, bytes4(keccak256("setFees(uint16,uint16)")));
        assertEq(ISettlementOracle.voidExpired.selector, bytes4(keccak256("voidExpired(address,uint32)")));
        assertEq(ISettlementOracle.setBounties.selector, bytes4(keccak256("setBounties(uint96,uint96)")));
        assertEq(ISettlementOracle.bounties.selector, bytes4(keccak256("bounties()")));
        assertEq(ILMSRMarket.claimable.selector, bytes4(keccak256("claimable(address)")));
        assertEq(ILMSRMarket.finalInfo.selector, bytes4(keccak256("finalInfo()")));
        assertEq(IMarketFactory.listDay.selector, bytes4(keccak256("listDay(address,uint32)")));
        assertEq(IExchangeCalendar.setSessions.selector, bytes4(keccak256("setSessions(uint32[],(uint64,uint64)[])")));
        assertEq(
            IStockTokenAllowList.setAsset.selector,
            bytes4(keccak256("setAsset(address,(address,uint32,uint16,uint16,uint96,uint96,bool))"))
        );
        assertEq(ISettlementOracle.settleClose.selector, bytes4(keccak256("settleClose(address,uint32,uint80)")));
        assertEq(IMarketFactory.setTemplate.selector, bytes4(keccak256("setTemplate(int16[],int16[])")));
        assertEq(IHousePool.allocate.selector, bytes4(keccak256("allocate(address,uint256)")));
        assertEq(IFeeRouter.creditBounty.selector, bytes4(keccak256("creditBounty(address,uint256)")));
        assertEq(IFeeRouter.fundBounty.selector, bytes4(keccak256("fundBounty(uint256)")));
        assertEq(IHousePool.claimWithdrawal.selector, bytes4(keccak256("claimWithdrawal(address)")));
        assertEq(IHousePool.setLimits.selector, bytes4(keccak256("setLimits(uint16,uint16,uint16)")));
        assertEq(IHousePool.limits.selector, bytes4(keccak256("limits()")));
        assertEq(IHousePool.tradedLiveMarkets.selector, bytes4(keccak256("tradedLiveMarkets()")));
        assertEq(IHousePool.owedWithdrawal.selector, bytes4(keccak256("owedWithdrawal(address)")));
        assertEq(IFeeRouter.claimTreasury.selector, bytes4(keccak256("claimTreasury()")));
        assertEq(IFeeRouter.setTreasury.selector, bytes4(keccak256("setTreasury(address)")));
        assertEq(IFeeRouter.bountyOwed.selector, bytes4(keccak256("bountyOwed(address)")));
        assertEq(IFeeRouter.bountyOwedTotal.selector, bytes4(keccak256("bountyOwedTotal()")));
        assertEq(IClsrStaking.setTiers.selector, bytes4(keccak256("setTiers(uint256[3])")));
        assertEq(IClsrStaking.pendingOf.selector, bytes4(keccak256("pendingOf(address)")));
        assertEq(IClsrStaking.discountBps.selector, bytes4(keccak256("discountBps(address)")));
        assertEq(ILMSRMarket.pullFees.selector, bytes4(keccak256("pullFees()")));
        assertEq(
            ILMSRMarket.initialize.selector,
            bytes4(
                keccak256(
                    "initialize((address,uint32,uint8,uint8,int64[],uint64,uint64,uint64,uint64,uint256,uint256,uint96,uint256[],uint16,uint16),address,address,address,address)"
                )
            )
        );
    }
}
