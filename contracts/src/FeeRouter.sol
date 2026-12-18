// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {IFeeRouter} from "./interfaces/IFeeRouter.sol";
import {IHousePool} from "./interfaces/IHousePool.sol";
import {ILMSRMarket} from "./interfaces/ILMSRMarket.sol";
import {IMarketFactory} from "./interfaces/IMarketFactory.sol";
import {TryTransfer} from "./lib/TryTransfer.sol";
import {ReentrancyGuardTransient} from "solady/utils/ReentrancyGuardTransient.sol";
import {SafeTransferLib} from "solady/utils/SafeTransferLib.sol";

/// @notice The fixed fee split (M7 spec §4, Backend §3.8): 80% to the pool, 10% to the treasury, 5% to settler
///         bounties, 5% to builder rebates; nothing to $CLSR holders or stakers. No setter changes the split.
///         Fees are pulled from a resolved market once. A refused payout (treasury, builder, settler) stays owed
///         and never reverts.
contract FeeRouter is IFeeRouter, ReentrancyGuardTransient {
    using SafeTransferLib for address;

    uint256 internal constant BPS = 10_000;
    uint256 public constant TREASURY_BPS = 1_000;
    uint256 public constant BOUNTY_BPS = 500;
    uint256 public constant BUILDER_BPS = 500;

    address public immutable USDG;
    IHousePool public immutable pool;
    IMarketFactory public immutable factory;
    address public immutable oracle;
    address public immutable timelock;

    address public treasury;
    uint256 public treasuryOwed;
    /// @dev Every USDG ever put into bounties and not yet paid out; bountyOwedTotal of it is already credited.
    uint256 public bountyFund;
    uint256 public bountyOwedTotal;
    /// @dev Σ over markets of (builderPot − builderPaid): rebates still claimable.
    uint256 public builderReserve;
    mapping(address => uint256) public bountyOwed;
    mapping(address => bool) public distributed;
    mapping(address => uint256) public builderPot;
    mapping(address => uint256) public builderPaid;
    mapping(address => mapping(address => bool)) public builderClaimed;

    constructor(address usdg, address pool_, address factory_, address oracle_, address timelock_, address treasury_) {
        if (
            usdg == address(0) || pool_ == address(0) || factory_ == address(0) || oracle_ == address(0)
                || timelock_ == address(0) || treasury_ == address(0)
        ) revert ZeroAddress();
        USDG = usdg;
        pool = IHousePool(pool_);
        factory = IMarketFactory(factory_);
        oracle = oracle_;
        timelock = timelock_;
        treasury = treasury_;
        emit TreasurySet(treasury_);
    }

    function _useTransientReentrancyGuardOnlyOnMainnet() internal pure override returns (bool) {
        return false; // 4663 supports TSTORE
    }

    // ------------------------------------------------------------------ fees

    /// @dev Anyone. The market's pullFees is router-only and Resolved-only, and returns 0 after the first pull.
    function distribute(address market) external nonReentrant {
        if (!factory.isMarket(market)) revert UnknownMarket();
        uint256 amount = ILMSRMarket(market).pullFees();
        if (amount == 0) return;
        uint256 pot = ILMSRMarket(market).builderFeesTotal() * BUILDER_BPS / BPS;
        uint256 toTreasury = amount * TREASURY_BPS / BPS;
        uint256 toBounty = amount * BOUNTY_BPS / BPS;
        uint256 toPool = amount - toTreasury - toBounty - pot; // 80%, the builderless 5% and every remainder
        distributed[market] = true;
        builderPot[market] += pot;
        builderReserve += pot;
        treasuryOwed += toTreasury;
        bountyFund += toBounty;
        USDG.safeTransfer(address(pool), toPool);
        pool.addFees(toPool);
        emit Distributed(market, amount, toPool, toTreasury, toBounty, pot, amount * BUILDER_BPS / BPS - pot);
    }

    /// @dev Anyone; pays `builder`. Once per (builder, market): floor(feesByBuilder × 5%). Markets not distributed or
    ///      already claimed are skipped. A refused transfer leaves every market in this call unclaimed.
    function claimBuilder(address builder, address[] calldata markets) external nonReentrant {
        uint256[] memory amounts = new uint256[](markets.length);
        uint256 total = 0;
        for (uint256 i = 0; i < markets.length; ++i) {
            address m = markets[i];
            if (!distributed[m] || builderClaimed[builder][m]) continue;
            uint256 a = ILMSRMarket(m).feesByBuilder(builder) * BUILDER_BPS / BPS;
            if (a == 0) continue;
            builderClaimed[builder][m] = true;
            builderPaid[m] += a;
            amounts[i] = a;
            total += a;
        }
        if (total == 0) return;
        builderReserve -= total;
        if (TryTransfer.tryTransfer(USDG, builder, total)) {
            emit BuilderClaimed(builder, total);
            return;
        }
        for (uint256 i = 0; i < markets.length; ++i) {
            if (amounts[i] == 0) continue;
            builderClaimed[builder][markets[i]] = false;
            builderPaid[markets[i]] -= amounts[i];
        }
        builderReserve += total;
        emit PayoutDeferred(builder, total);
    }

    function claimTreasury() external nonReentrant {
        uint256 amount = treasuryOwed;
        if (amount == 0) return;
        address to = treasury;
        treasuryOwed = 0;
        if (TryTransfer.tryTransfer(USDG, to, amount)) {
            emit TreasuryClaimed(to, amount);
        } else {
            treasuryOwed = amount;
            emit PayoutDeferred(to, amount);
        }
    }

    function setTreasury(address treasury_) external {
        if (msg.sender != timelock) revert NotTimelock();
        if (treasury_ == address(0)) revert ZeroAddress();
        treasury = treasury_;
        emit TreasurySet(treasury_);
    }

    // ------------------------------------------------------------------ bounties

    /// @dev No external call and no guard: it cannot revert for a funding reason (M1 obligation 4, I14). A shortfall
    ///      is dropped, never owed later.
    function creditBounty(address settler, uint256 amount) external {
        if (msg.sender != oracle && msg.sender != address(factory)) revert NotSettlementSource();
        uint256 avail = bountyFund - bountyOwedTotal;
        uint256 credited = amount < avail ? amount : avail;
        if (credited != 0) {
            bountyOwed[settler] += credited;
            bountyOwedTotal += credited;
        }
        emit BountyCredited(settler, amount, credited);
    }

    function claimBounty(address settler) external nonReentrant {
        uint256 amount = bountyOwed[settler];
        if (amount == 0) return;
        bountyOwed[settler] = 0;
        bountyOwedTotal -= amount;
        bountyFund -= amount;
        if (!TryTransfer.tryTransfer(USDG, settler, amount)) {
            bountyOwed[settler] = amount;
            bountyOwedTotal += amount;
            bountyFund += amount;
            emit PayoutDeferred(settler, amount);
        }
    }

    function fundBounty(uint256 amount) external nonReentrant {
        bountyFund += amount;
        USDG.safeTransferFrom(msg.sender, address(this), amount);
        emit BountyFunded(msg.sender, amount);
    }

    function bountyBalance() external view returns (uint256) {
        return bountyFund - bountyOwedTotal;
    }
}
