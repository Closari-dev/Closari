// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {IExchangeCalendar} from "./interfaces/IExchangeCalendar.sol";
import {IFeeRouter} from "./interfaces/IFeeRouter.sol";
import {IHousePool} from "./interfaces/IHousePool.sol";
import {ILMSRMarket} from "./interfaces/ILMSRMarket.sol";
import {IMarketFactory} from "./interfaces/IMarketFactory.sol";
import {ISettlementOracle} from "./interfaces/ISettlementOracle.sol";
import {IStockTokenAllowList} from "./interfaces/IStockTokenAllowList.sol";
import {IStockToken} from "./interfaces/external/IStockToken.sol";
import {Constants} from "./lib/Constants.sol";
import {PriorMath} from "./lib/PriorMath.sol";
import {StrikeMath} from "./lib/StrikeMath.sol";
import {AggregatorV3Interface} from "@chainlink/AggregatorV3Interface.sol";
import {LibClone} from "solady/utils/LibClone.sol";
import {ReentrancyGuard} from "solady/utils/ReentrancyGuard.sol";
import {SafeCastLib} from "solady/utils/SafeCastLib.sol";

/// @dev The one HousePool view the listing needs beyond the frozen IHousePool.
interface IPoolFreeze {
    /// @notice Deposits are refused from this moment on; type(uint64).max while no traded market is live.
    function freezeFrom() external view returns (uint64);
}

/// @notice Permissionless daily listing of template markets per stock token (Backend §3.3, audit fixes included).
contract MarketFactory is IMarketFactory, ReentrancyGuard {
    struct Params {
        address calendar;
        address allowList;
        address pool;
        address oracle;
        address router;
        address staking;
        address marketImpl;
        address timelock;
        address guardian;
    }

    /// @dev One market to open; keeps _open's stack small.
    struct Spec {
        address token;
        uint32 dayId;
        uint256 index;
        Kind kind;
        int64[] edges;
        uint96 budget;
        uint16 volBps;
    }

    error ZeroAddress();
    /// @notice listDay: a traded market of an earlier day is not swept yet, so the pool's deposits and withdrawal queue
    ///         are closed. Declared here because IMarketFactory is frozen.
    error SweepsPending();

    uint64 internal constant NO_LISTING_BEFORE_HALT = 3_600; // at least VOID_TWAP_WINDOW and RAMP_WINDOW (M9 H2)
    uint32 internal constant CALENDAR_LOOKBACK = 10;
    uint256 internal constant REF_MIN_TICKS = 20; // scale guard: $10 at a $0.50 tick (spec §8)
    uint256 internal constant REF_MAX_TICKS = 1_000_000; // $500,000 at a $0.50 tick
    int256 internal constant REF_JUMP_FACTOR = 2; // the reference against the previous close, like the oracle's guard
    uint256 internal constant MAX_STRIKES = 8;
    uint256 internal constant MAX_EDGES = 7;
    uint96 internal constant MAX_LISTING_BOUNTY = 5e6;
    uint96 internal constant LAUNCH_LISTING_BOUNTY = 1e6;

    uint8 internal constant SKIP_COLLAPSED = 1;
    uint8 internal constant SKIP_BUDGET = 2;
    uint8 internal constant SKIP_POOL_REFUSED = 3;
    uint8 internal constant SKIP_NO_EDGE = 4;
    uint8 internal constant SKIP_NARROW_BUCKET = 6;

    IExchangeCalendar public immutable calendar;
    IStockTokenAllowList public immutable allowList;
    IHousePool public immutable pool;
    ISettlementOracle public immutable oracle;
    IFeeRouter public immutable router;
    address public immutable staking;
    address public immutable marketImpl;
    address public immutable timelock;
    address public immutable guardian;

    bool public listingPaused;
    uint96 public listingBounty;
    uint16 internal _baseFeeBps;
    uint16 internal _rampMaxBps;
    int16[] internal _strikeBps;
    int16[] internal _edgeBps;

    mapping(address => mapping(uint32 => DayInfo)) internal _days;
    mapping(address => mapping(uint32 => bool)) public isSkipped;
    mapping(address => bool) public isMarket;
    mapping(uint32 => bool) public hasMarkets;

    modifier onlyTimelock() {
        if (msg.sender != timelock) revert NotTimelock();
        _;
    }

    modifier onlyGuardian() {
        if (msg.sender != guardian) revert NotGuardian();
        _;
    }

    constructor(Params memory p) {
        if (
            p.calendar == address(0) || p.allowList == address(0) || p.pool == address(0) || p.oracle == address(0)
                || p.router == address(0) || p.staking == address(0) || p.marketImpl == address(0)
                || p.timelock == address(0) || p.guardian == address(0)
        ) revert ZeroAddress();
        calendar = IExchangeCalendar(p.calendar);
        allowList = IStockTokenAllowList(p.allowList);
        pool = IHousePool(p.pool);
        oracle = ISettlementOracle(p.oracle);
        router = IFeeRouter(p.router);
        staking = p.staking;
        marketImpl = p.marketImpl;
        timelock = p.timelock;
        guardian = p.guardian;

        int16[] memory s = new int16[](6);
        (s[0], s[1], s[2], s[3], s[4], s[5]) = (-500, -300, -150, 150, 300, 500);
        int16[] memory e = new int16[](2);
        (e[0], e[1]) = (-150, 150);
        _setTemplate(s, e); // C13: six strikes and a three-bucket range
        listingBounty = LAUNCH_LISTING_BOUNTY;
        emit ListingBountySet(LAUNCH_LISTING_BOUNTY);
        _baseFeeBps = 50;
        _rampMaxBps = 250;
        emit FeesSet(50, 250);
    }

    // ------------------------------------------------------------------ listing

    function listDay(address token, uint32 dayId) external nonReentrant returns (address[] memory markets) {
        if (listingPaused) revert ListingIsPaused();
        DayInfo storage day = _days[token][dayId];
        if (day.createdTs != 0) revert AlreadyListed(token, dayId);
        if (isSkipped[token][dayId]) revert DaySkipped(token, dayId);
        IStockTokenAllowList.Asset memory a = allowList.asset(token);
        if (!a.listed || !allowList.isGenuine(token)) revert AssetNotListed(token);
        IExchangeCalendar.Session memory s = calendar.session(dayId);
        if (s.closeTs == 0) revert NoSession(dayId);
        uint32 prev = calendar.prevTradingDay(dayId, CALENDAR_LOOKBACK);
        if (prev != 0 && block.timestamp < calendar.session(prev).closeTs) revert TooEarly(dayId);
        // Trading ends at the open. A later listing would cut the fee ramp and the void average short, and its lister
        // would know most of the night already (M9 H2).
        if (block.timestamp + NO_LISTING_BEFORE_HALT >= s.openTs) revert TooLate(dayId);
        uint256 mult = _checkCorporateActions(token, s.closeTs);
        if (pool.maturedQueuePending()) revert QueuePending();
        // A new day traded before the last sweep would keep deposits and the queue closed for another day.
        if (block.timestamp >= IPoolFreeze(address(pool)).freezeFrom()) revert SweepsPending();
        (int256 ref8, uint80 refRound) = _reference(token, prev, a);

        day.createdTs = uint64(block.timestamp);
        day.openTs = s.openTs;
        day.closeTs = s.closeTs;
        day.clFeed = a.clFeed;
        day.tieBandBps = a.tieBandBps;
        day.refRoundId = refRound;
        day.multiplierSnapshot = mult;
        day.refPrice8 = SafeCastLib.toInt64(ref8);
        hasMarkets[dayId] = true;

        markets = _createMarkets(token, dayId, a);
        if (!_anyOpened(markets)) revert NoMarketsOpened(token, dayId);
        day.markets = markets;
        if (listingBounty != 0) router.creditBounty(msg.sender, listingBounty);
        emit DayListed(token, dayId, day.refPrice8, refRound, mult, markets);
    }

    function _checkCorporateActions(address token, uint64 closeTs) internal view returns (uint256 mult) {
        IStockToken t = IStockToken(token);
        if (t.oraclePaused()) revert OraclePaused(token);
        mult = t.uiMultiplier();
        if (t.newUIMultiplier() != mult && t.effectiveAt() <= closeTs + Constants.CA_AFTER) {
            revert CorporateActionPending(token);
        }
    }

    /// @dev The listing reference: always the asset proxy's latest round, because a listing can be hours later than the
    ///      last close and the token has traded since. The close of `prev`, the trading day directly before (0 if none
    ///      exists), only bounds it, and only when that day was listed and is not void. A listed `prev` that is not
    ///      final blocks (Chainlink settlement spec §8, C15).
    function _reference(address token, uint32 prev, IStockTokenAllowList.Asset memory a)
        internal
        view
        returns (int256 ref8, uint80 refRound)
    {
        int256 prevClose8 = 0;
        if (_days[token][prev].createdTs != 0) {
            ISettlementOracle.CloseResult memory r = oracle.closeResult(token, prev);
            if (!r.final_) revert PreviousDayNotFinal(token, prev);
            if (r.dayVoid == ISettlementOracle.VoidReason.NONE) prevClose8 = r.price8;
        }
        return _referenceFromFeed(a.clFeed, a.tickPrice8, prevClose8);
    }

    /// @dev The proxy's latest round, positive and within int64, fresh, on the asset's price scale (20 to 1,000,000
    ///      ticks) and within a factor of 2 of the previous close, if there is one (0 if not). The last two catch a
    ///      mis-scaled feed, which the settlement jump guard, anchored on this reference, could not (spec §8). Token
    ///      terms already: never multiplied (I11), and a share split does not move them, so no multiplier is compared
    ///      (C32).
    function _referenceFromFeed(address feed, uint32 tick, int256 prevClose8)
        internal
        view
        returns (int256 ref8, uint80 refRound)
    {
        uint256 updatedAt;
        (refRound, ref8,, updatedAt,) = AggregatorV3Interface(feed).latestRoundData();
        if (ref8 <= 0 || ref8 > type(int64).max) revert BadReferencePrice();
        if (updatedAt > block.timestamp || block.timestamp - updatedAt > Constants.CL_STALE_MAX) {
            revert ReferenceStale(updatedAt);
        }
        if (uint256(ref8) < REF_MIN_TICKS * tick || uint256(ref8) > REF_MAX_TICKS * tick) revert BadReferencePrice();
        if (prevClose8 > 0 && (ref8 * REF_JUMP_FACTOR < prevClose8 || ref8 > prevClose8 * REF_JUMP_FACTOR)) {
            revert BadReferencePrice();
        }
    }

    function _createMarkets(address token, uint32 dayId, IStockTokenAllowList.Asset memory a)
        internal
        returns (address[] memory markets)
    {
        int16[] memory sb = _strikeBps;
        int16[] memory eb = _edgeBps;
        uint256 nAbove = sb.length;
        markets = new address[](nAbove + (eb.length != 0 ? 1 : 0));
        int256 ref8 = _days[token][dayId].refPrice8;

        int64[] memory strikes = StrikeMath.positional(ref8, sb, a.tickPrice8);
        for (uint256 i; i < nAbove; ++i) {
            int64[] memory edge = new int64[](1);
            edge[0] = strikes[i];
            Spec memory sp = Spec(token, dayId, i, Kind.ABOVE, edge, a.budgetAbove, a.volBps);
            if (strikes[i] == 0) _skipped(sp, SKIP_COLLAPSED);
            else markets[i] = _open(sp);
        }
        if (eb.length != 0) {
            int64[] memory edges = StrikeMath.compact(StrikeMath.positional(ref8, eb, a.tickPrice8));
            Spec memory sp = Spec(token, dayId, nAbove, Kind.RANGE, edges, a.budgetRange, a.volBps);
            if (edges.length == 0) _skipped(sp, SKIP_NO_EDGE);
            else if (_narrowBucket(edges, a.tieBandBps)) _skipped(sp, SKIP_NARROW_BUCKET);
            else markets[nAbove] = _open(sp);
        }
    }

    /// @dev Skip reason 6 (spec §6.4): an inner bucket [e_j, e_{j+1}] can only win when it is wider than two bands; three
    ///      are required, (e_{j+1} − e_j) × 10,000 ≥ 3 × band × e_{j+1}, which leaves a winnable core one band wide.
    function _narrowBucket(int64[] memory e, uint16 band) internal pure returns (bool) {
        for (uint256 j = 1; j < e.length; ++j) {
            uint256 width = uint256(int256(e[j]) - int256(e[j - 1]));
            if (width * 10_000 < 3 * uint256(band) * uint256(int256(e[j]))) return true;
        }
        return false;
    }

    function _anyOpened(address[] memory markets) internal pure returns (bool) {
        for (uint256 i; i < markets.length; ++i) {
            if (markets[i] != address(0)) return true;
        }
        return false;
    }

    /// @dev The pool has no room for this budget yet. Skipping the market would fix the day without it for good, so
    ///      the whole listing reverts with the pool's own error and the day stays listable.
    function _clearsBySweepOrQueue(bytes memory err) internal pure returns (bool) {
        bytes4 sel = bytes4(err);
        return sel == IHousePool.ReserveCapExceeded.selector || sel == IHousePool.QueueFirst.selector;
    }

    function _open(Spec memory sp) internal returns (address m) {
        uint256[] memory prior = _prior(sp);
        uint256 b = PriorMath.liquidity(sp.budget, prior);
        if (b == 0) {
            _skipped(sp, SKIP_BUDGET);
            return address(0);
        }
        bytes32 salt = _salt(sp.token, sp.dayId, sp.index);
        m = LibClone.predictDeterministicAddress(marketImpl, salt, address(this));
        isMarket[m] = true; // the pool may check isMarket during allocate
        try pool.allocate(m, sp.budget) {}
        catch (bytes memory err) {
            if (err.length == 0) revert AllocationFailed();
            if (_clearsBySweepOrQueue(err)) {
                assembly ("memory-safe") {
                    revert(add(err, 0x20), mload(err))
                }
            }
            isMarket[m] = false;
            _skipped(sp, SKIP_POOL_REFUSED);
            return address(0);
        }
        LibClone.cloneDeterministic(marketImpl, salt);
        ILMSRMarket(m)
            .initialize(_config(sp, prior, b * 1e12), address(pool), address(oracle), address(router), staking);
    }

    function _config(Spec memory sp, uint256[] memory prior, uint256 bWad)
        internal
        view
        returns (ILMSRMarket.Config memory c)
    {
        DayInfo storage day = _days[sp.token][sp.dayId];
        c.token = sp.token;
        c.dayId = sp.dayId;
        c.kind = sp.kind;
        c.n = uint8(prior.length);
        c.edges = sp.edges;
        c.createdTs = day.createdTs;
        c.openTs = day.openTs;
        c.haltTs = day.openTs; // trading ends when the session opens, early-close days included (M9 H1)
        c.closeTs = day.closeTs;
        c.multiplierSnapshot = day.multiplierSnapshot;
        c.bWad = bWad;
        c.budget = sp.budget;
        c.priorWad = prior;
        c.baseFeeBps = _baseFeeBps;
        c.rampMaxBps = _rampMaxBps;
    }

    function _prior(Spec memory sp) internal view returns (uint256[] memory) {
        return PriorMath.floorNormalize(PriorMath.raw(_days[sp.token][sp.dayId].refPrice8, sp.edges, sp.volBps));
    }

    function _skipped(Spec memory sp, uint8 reason) internal {
        emit MarketSkipped(sp.token, sp.dayId, uint8(sp.index), reason);
    }

    function _salt(address token, uint32 dayId, uint256 index) internal pure returns (bytes32) {
        return keccak256(abi.encode(token, dayId, index));
    }

    // ------------------------------------------------------------------ views

    function dayInfo(address token, uint32 dayId) external view returns (DayInfo memory) {
        return _days[token][dayId];
    }

    function marketsOf(address token, uint32 dayId) external view returns (address[] memory) {
        return _days[token][dayId].markets;
    }

    function predictMarket(address token, uint32 dayId, uint256 index) external view returns (address) {
        return LibClone.predictDeterministicAddress(marketImpl, _salt(token, dayId, index), address(this));
    }

    function template() external view returns (int16[] memory strikeBps, int16[] memory edgeBps) {
        return (_strikeBps, _edgeBps);
    }

    // ------------------------------------------------------------------ roles

    function setTemplate(int16[] calldata strikeBps, int16[] calldata edgeBps) external onlyTimelock {
        _setTemplate(strikeBps, edgeBps);
    }

    function setListingBounty(uint96 amount) external onlyTimelock {
        if (amount > MAX_LISTING_BOUNTY) revert BountyTooHigh();
        listingBounty = amount;
        emit ListingBountySet(amount);
    }

    function setFees(uint16 baseFeeBps, uint16 rampMaxBps) external onlyTimelock {
        if (baseFeeBps > Constants.MAX_BASE_FEE_BPS || rampMaxBps > Constants.MAX_RAMP_BPS) revert BadFees();
        (_baseFeeBps, _rampMaxBps) = (baseFeeBps, rampMaxBps);
        emit FeesSet(baseFeeBps, rampMaxBps);
    }

    function fees() external view returns (uint16 baseFeeBps, uint16 rampMaxBps) {
        return (_baseFeeBps, _rampMaxBps);
    }

    function setListingPaused(bool paused) external onlyGuardian {
        listingPaused = paused;
        emit ListingPaused(paused);
    }

    function setSkip(address[] calldata tokens, uint32[] calldata dayIds, bool skip) external onlyGuardian {
        if (tokens.length != dayIds.length) revert LengthMismatch();
        for (uint256 i; i < tokens.length; ++i) {
            isSkipped[tokens[i]][dayIds[i]] = skip;
            emit SkipSet(tokens[i], dayIds[i], skip);
        }
    }

    function guardianVoid(address market, bytes32 reasonHash) external onlyGuardian {
        if (!isMarket[market]) revert UnknownMarket(market);
        if (block.timestamp >= ILMSRMarket(market).config().haltTs) revert PastHalt(market);
        ILMSRMarket(market).voidMarket(uint8(ISettlementOracle.VoidReason.GUARDIAN));
        emit GuardianVoided(market, reasonHash);
    }

    function _setTemplate(int16[] memory s, int16[] memory e) internal {
        if (s.length > MAX_STRIKES || e.length > MAX_EDGES) revert BadTemplate();
        if (s.length == 0 && e.length == 0) revert BadTemplate();
        _checkBps(s);
        _checkBps(e);
        _strikeBps = s;
        _edgeBps = e;
        emit TemplateSet(s, e);
    }

    function _checkBps(int16[] memory a) internal pure {
        for (uint256 i; i < a.length; ++i) {
            if (a[i] <= -10_000 || a[i] >= 10_000) revert BadTemplate();
            if (i != 0 && a[i] <= a[i - 1]) revert BadTemplate();
        }
    }
}
