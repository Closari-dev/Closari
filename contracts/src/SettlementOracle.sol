// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {IFeeRouter} from "./interfaces/IFeeRouter.sol";
import {ILMSRMarket} from "./interfaces/ILMSRMarket.sol";
import {IMarketFactory} from "./interfaces/IMarketFactory.sol";
import {ISettlementOracle} from "./interfaces/ISettlementOracle.sol";
import {IStockToken} from "./interfaces/external/IStockToken.sol";
import {Constants} from "./lib/Constants.sol";
import {AggregatorV3Interface} from "@chainlink/AggregatorV3Interface.sol";
import {ReentrancyGuardTransient} from "solady/utils/ReentrancyGuardTransient.sol";

/// @notice One close result per (token, dayId): the answer of the asset's last Chainlink round written at or before the
///         bell, read through the proxy snapshotted at listing (Chainlink settlement spec §4). The caller names the
///         round and the contract checks that it is the only possible one, so the result never depends on the caller
///         (I18). Every other input comes from the factory's listing snapshot (I17).
contract SettlementOracle is ISettlementOracle, ReentrancyGuardTransient {
    /// @notice settleClose needs block.timestamp > closeTs + SETTLE_DELAY (spec §4.1, C31). A Chainlink aggregator hides
    ///         new rounds from the proxy it treats as its SVR (Smart Value Recapture) proxy until a cutoff set by its
    ///         owner has passed, so right after the bell the round before the true close could still look like the latest
    ///         one, and a caller would choose the price by choosing the second. After the delay, every round written at
    ///         or before the bell is visible for any cutoff up to SETTLE_DELAY, as long as fewer than the aggregator's
    ///         maxSyncIterations newer rounds are still hidden (20 on NVDA's aggregator). A standard proxy has neither
    ///         limit; every clFeed must be one.
    uint64 public constant SETTLE_DELAY = 300;
    /// @notice Counted from closeTs: settleClose works until then, voidExpired after it.
    uint64 public constant SETTLE_WINDOW = 7_200;
    uint96 public constant MAX_BOUNTY = 5e6;
    /// @notice The answer must lie within this factor of the day's refPrice8 (spec §4.4, guard 5).
    int256 public constant JUMP_FACTOR = 2;
    /// @notice Gas forwarded to the one read whose revert means "absent": the round after the hint in an old phase.
    uint256 public constant CL_GAS = 200_000;

    /// @notice The caller left too little gas for CL_GAS to be forwarded in full (EIP-150 keeps 1/64 back), so a
    ///         failing read could be caller-starved rather than absent. Contract-level, not in the interface.
    error ClGasTooLow();

    IMarketFactory public immutable factory;
    IFeeRouter public immutable router;
    address public immutable timelock;

    struct Close {
        CloseResult r;
        bool batchPaid;
    }

    mapping(address => mapping(uint32 => Close)) internal _close;
    uint96 internal _closeBounty;
    uint96 internal _batchBounty;

    constructor(address factory_, address router_, address timelock_) {
        factory = IMarketFactory(factory_);
        router = IFeeRouter(router_);
        timelock = timelock_;
    }

    function _useTransientReentrancyGuardOnlyOnMainnet() internal pure override returns (bool) {
        return false; // 4663 supports TSTORE
    }

    // ------------------------------------------------------------------ admin and views

    function setBounties(uint96 closeBounty, uint96 batchBounty) external {
        if (msg.sender != timelock) revert NotTimelock();
        if (closeBounty > MAX_BOUNTY || batchBounty > MAX_BOUNTY) revert BountyTooHigh();
        (_closeBounty, _batchBounty) = (closeBounty, batchBounty);
        emit BountiesSet(closeBounty, batchBounty);
    }

    function bounties() external view returns (uint96, uint96) {
        return (_closeBounty, _batchBounty);
    }

    function closeResult(address token, uint32 dayId) external view returns (CloseResult memory) {
        return _close[token][dayId].r;
    }

    // ------------------------------------------------------------------ close

    /// @notice Spec §4.3: later than SETTLE_DELAY after the bell and within SETTLE_WINDOW of it, the hinted round is
    ///         checked (§4.2), the guards run (§4.4), and the result is final at once. The caller is credited the close
    ///         bounty, also for a guard void.
    function settleClose(address token, uint32 dayId, uint80 roundId) external nonReentrant {
        IMarketFactory.DayInfo memory d = _day(token, dayId);
        if (block.timestamp <= d.closeTs + SETTLE_DELAY) revert TooEarly();
        if (block.timestamp > d.closeTs + SETTLE_WINDOW) revert TooLate();
        CloseResult storage r = _close[token][dayId].r;
        if (r.final_) revert AlreadyFinal();
        (int256 answer, uint256 updatedAt, uint80 latest) = _closeRound(d.clFeed, roundId, d.closeTs);
        VoidReason v = _guards(token, d, answer, updatedAt);
        int64 p = _store(r, roundId, answer, updatedAt, v);
        emit CloseSettled(token, dayId, roundId, answer, uint64(updatedAt), latest, v);
        emit DayFinal(token, dayId, p, v);
        _credit(msg.sender, _closeBounty);
    }

    /// @dev Writes the final result once (I8). `price8` is the answer whenever it fits int64, void or not, so the
    ///      record shows what the feed said; the factory reads it only from a day without a void.
    function _store(CloseResult storage r, uint80 roundId, int256 answer, uint256 updatedAt, VoidReason v)
        internal
        returns (int64 p)
    {
        p = answer > 0 && answer <= type(int64).max ? int64(answer) : int64(0);
        r.price8 = p;
        r.roundId = roundId;
        r.updatedAt = uint64(updatedAt);
        r.dayVoid = v;
        r.final_ = true;
    }

    function voidExpired(address token, uint32 dayId) external nonReentrant {
        IMarketFactory.DayInfo memory d = _day(token, dayId);
        CloseResult storage r = _close[token][dayId].r;
        if (r.final_) revert AlreadyFinal();
        if (block.timestamp <= d.closeTs + SETTLE_WINDOW) revert TooEarly();
        r.dayVoid = VoidReason.NO_PRICE;
        r.final_ = true; // I8; no round, no bounty
        emit DayFinal(token, dayId, 0, VoidReason.NO_PRICE);
    }

    // ------------------------------------------------------------------ settlement

    function settleMarkets(address token, uint32 dayId, uint256 from, uint256 to) external nonReentrant {
        IMarketFactory.DayInfo memory d = _day(token, dayId);
        Close storage s = _close[token][dayId];
        if (!s.r.final_) revert NotFinal();
        CloseResult memory r = s.r;
        if (to > d.markets.length) to = d.markets.length;
        uint256 settled;
        for (uint256 i = from; i < to; ++i) {
            ILMSRMarket m = ILMSRMarket(d.markets[i]);
            // M1 obligation 2: skip empty slots and markets already final (e.g. after guardianVoid).
            if (address(m) == address(0) || m.state() != ILMSRMarket.State.Trading) continue;
            _settle(m, r, d.tieBandBps);
            ++settled;
        }
        if (settled != 0 && !s.batchPaid && _noneTrading(d.markets)) {
            s.batchPaid = true;
            _credit(msg.sender, _batchBounty);
        }
    }

    /// @dev True when no listed market of the day is still Trading (M4 spec §3.2): the batch bounty pays the call that
    ///      finishes the day, so a one-market call cannot take it. Guardian-voided markets count as finished.
    function _noneTrading(address[] memory markets) internal view returns (bool) {
        for (uint256 i; i < markets.length; ++i) {
            if (markets[i] != address(0) && ILMSRMarket(markets[i]).state() == ILMSRMarket.State.Trading) return false;
        }
        return true;
    }

    /// @dev A day void wins over the edges; then TIE_ZONE when any edge lies within the band (spec §6.2); else the
    ///      winner is the number of edges below S (ABOVE: 1 if S > K; RANGE: the bucket index).
    function _settle(ILMSRMarket m, CloseResult memory r, uint16 band) internal {
        if (r.dayVoid != VoidReason.NONE) {
            m.voidMarket(uint8(r.dayVoid));
            return;
        }
        int64[] memory e = m.config().edges;
        uint8 w;
        for (uint256 j; j < e.length; ++j) {
            if (_tie(r.price8, e[j], band)) {
                m.voidMarket(uint8(VoidReason.TIE_ZONE));
                return;
            }
            if (e[j] < r.price8) ++w;
        }
        m.resolve(w, r.price8);
    }

    /// @dev |S − E| × 10,000 ≤ band × S: inclusive, relative to S, exact integers, no tick rounding (spec §6.2, C12).
    ///      S > 0 on any day without a void.
    function _tie(int256 s, int256 e, uint16 band) internal pure returns (bool) {
        return _absDiff(s, e) * 10_000 <= uint256(band) * uint256(s);
    }

    // ------------------------------------------------------------------ the close round (spec §4.2)

    /// @dev Checks that `rid` is the close round of `feed` for the bell `c` and returns its answer, its updatedAt and the
    ///      proxy's latest round id. The current phase P: `rid` is at most the latest round, written at or before `c`,
    ///      and is the latest round or the next one is written after `c`. The phase before (P > 1): the current phase
    ///      holds no round at or before `c` (else PhaseMismatch), the hinted round is at or before `c` and the next
    ///      round of its phase is absent or after `c`. Any other phase reverts PhaseMismatch, any other round BadRound.
    function _closeRound(address feed, uint80 rid, uint64 c)
        internal
        view
        returns (int256 answer, uint256 updatedAt, uint80 latest)
    {
        AggregatorV3Interface f = AggregatorV3Interface(feed);
        (latest,,,,) = f.latestRoundData();
        if (uint64(rid) == 0) revert BadRound();
        uint256 cur = uint256(latest) >> 64;
        uint256 p = uint256(rid) >> 64;
        if (p == cur) {
            if (uint64(rid) > uint64(latest)) revert BadRound();
            (answer, updatedAt) = _round(f, rid, c);
            if (rid != latest && _updatedAt(f, rid + 1) <= c) revert BadRound();
        } else if (cur > 1 && p + 1 == cur) {
            if (uint64(latest) != 0 && _updatedAt(f, uint80((cur << 64) | 1)) <= c) revert PhaseMismatch();
            (answer, updatedAt) = _round(f, rid, c);
            uint256 next = _nextInOldPhase(f, rid + 1);
            if (next != 0 && next <= c) revert BadRound();
        } else {
            revert PhaseMismatch();
        }
    }

    /// @dev The hinted round: written (updatedAt != 0) at or before the bell, else BadRound.
    function _round(AggregatorV3Interface f, uint80 rid, uint64 c) internal view returns (int256 answer, uint256 at) {
        (, answer,, at,) = f.getRoundData(rid);
        if (at == 0 || at > c) revert BadRound();
    }

    function _updatedAt(AggregatorV3Interface f, uint80 rid) internal view returns (uint256 at) {
        (,,, at,) = f.getRoundData(rid);
    }

    /// @dev The round after the hint in an old phase. An OCR aggregator answers zeros for a round it never wrote and an
    ///      older one reverts: either means absent (0). The read gets the whole CL_GAS stipend, so a revert cannot be
    ///      the caller starving it (EIP-150 forwards at most 63/64 of what is left).
    function _nextInOldPhase(AggregatorV3Interface f, uint80 next) internal view returns (uint256 at) {
        if (gasleft() < CL_GAS + CL_GAS / 63 + 10_000) revert ClGasTooLow();
        try f.getRoundData{gas: CL_GAS}(next) returns (uint80, int256, uint256, uint256 u, uint80) {
            at = u;
        } catch {}
    }

    // ------------------------------------------------------------------ guards (spec §4.4)

    /// @dev In order; the earliest that fails is the day void. Final, not retryable: the close round is unique.
    function _guards(address token, IMarketFactory.DayInfo memory d, int256 answer, uint256 at)
        internal
        view
        returns (VoidReason)
    {
        VoidReason v = _corporateAction(token, d);
        if (v != VoidReason.NONE) return v;
        if (answer <= 0 || answer > type(int64).max) return VoidReason.BAD_PRICE;
        if (d.closeTs - at > Constants.CL_STALE_MAX) return VoidReason.STALE;
        int256 ref = d.refPrice8;
        if (answer * JUMP_FACTOR < ref || answer > ref * JUMP_FACTOR) return VoidReason.BAD_PRICE;
        return VoidReason.NONE;
    }

    /// @dev Guards 1 and 2, read in the settling call: a multiplier change, a change scheduled inside
    ///      [createdTs, closeTs + CA_AFTER], or a paused oracle on the token.
    function _corporateAction(address token, IMarketFactory.DayInfo memory d) internal view returns (VoidReason) {
        IStockToken t = IStockToken(token);
        uint256 snap = d.multiplierSnapshot;
        if (t.uiMultiplier() != snap) return VoidReason.CORP_ACTION;
        if (t.newUIMultiplier() != snap) {
            uint256 at = t.effectiveAt();
            if (at >= d.createdTs && at <= uint256(d.closeTs) + Constants.CA_AFTER) return VoidReason.CORP_ACTION;
        }
        if (t.oraclePaused()) return VoidReason.ORACLE_PAUSED;
        return VoidReason.NONE;
    }

    // ------------------------------------------------------------------ internals

    function _day(address token, uint32 dayId) internal view returns (IMarketFactory.DayInfo memory d) {
        d = factory.dayInfo(token, dayId);
        if (d.createdTs == 0) revert NotListed(token, dayId);
    }

    function _absDiff(int256 a, int256 b) internal pure returns (uint256) {
        return a > b ? uint256(a - b) : uint256(b - a);
    }

    /// @dev The router must never revert here (M1 obligation 4). `to` is always msg.sender, never zero.
    function _credit(address to, uint96 amount) internal {
        if (amount != 0) router.creditBounty(to, amount);
    }
}
