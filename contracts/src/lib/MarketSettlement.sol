// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {IHousePool} from "../interfaces/IHousePool.sol";
import {ILMSRMarket} from "../interfaces/ILMSRMarket.sol";
import {IMarketFactory} from "../interfaces/IMarketFactory.sol";
import {Constants} from "./Constants.sol";
import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";
import {SafeTransferLib} from "solady/utils/SafeTransferLib.sol";

/// @notice The market's own getters, which the library reads by self-call while running in the market's context.
interface IMarketSelf {
    function factory() external view returns (address);
    function oracle() external view returns (address);
    function pool() external view returns (address);
    function router() external view returns (address);
    function USDG() external view returns (address);
}

/// @notice A linked library holding LMSRMarket's settlement logic (M3 spec §3): config checks, void prices and reserve,
///         claims, sweep and fee pull. Its code lives once, outside every market clone's bytecode budget, and no trade
///         path calls it. It runs by DELEGATECALL in the market's context: it reads the market through self-calls to
///         the market's public views and through storage parameters, moves USDG from the market's address and emits
///         the market's events. Its state-changing functions cannot be called directly (Solidity's library call
///         protection).
library MarketSettlement {
    using SafeTransferLib for address;

    uint8 private constant TIE_ZONE = 3; // ISettlementOracle.VoidReason.TIE_ZONE
    uint8 private constant CORP_ACTION = 4; // ISettlementOracle.VoidReason.CORP_ACTION

    /// @notice Every `initialize` check (M2 + the M3 deferred self-checks, M3 spec §8). Returns min_i priorWad[i].
    function validateConfig(ILMSRMarket.Config calldata c, address pool, address oracle)
        public
        pure
        returns (uint256 pMin)
    {
        uint256 n = c.n;
        if (
            c.token == address(0) || pool == address(0) || oracle == address(0) || n < 2 || n > 8
                || c.priorWad.length != n || c.bWad < Constants.B_MIN * 1e12 || c.bWad > Constants.B_MAX * 1e12
                || c.createdTs >= c.haltTs || c.haltTs >= c.closeTs || c.haltTs <= Constants.RAMP_WINDOW
                || c.baseFeeBps > Constants.MAX_BASE_FEE_BPS || c.rampMaxBps > Constants.MAX_RAMP_BPS
        ) revert ILMSRMarket.BadConfig();
        uint256 sum;
        pMin = type(uint256).max;
        for (uint256 i; i < n; ++i) {
            uint256 p = c.priorWad[i];
            if (p < Constants.PRIOR_MIN) revert ILMSRMarket.BadConfig();
            sum += p;
            if (p < pMin) pMin = p;
        }
        if (sum != 1e18) revert ILMSRMarket.BadConfig();
        // Loss bound (M2 spec §3): b · ln(1/p_min) ≤ budget, in base units (bWad = b · 1e12, ln in WAD).
        uint256 ln = uint256(FixedPointMathLib.lnWad(int256(FixedPointMathLib.divWad(1e18, pMin))));
        if (FixedPointMathLib.fullMulDiv(c.bWad, ln, 1e30) > c.budget) revert ILMSRMarket.BadConfig();
        _checkEdges(c, n);
    }

    /// @notice v_i = floor((c1_i − c0_i) / w), or the prior when w == 0 (M3 spec §5). Σ v ≤ 1e18 because
    ///         Σ (c1_i − c0_i) = w · 1e18 exactly (the last cumulative entry is implied) and each term is floored.
    function voidPrices(uint256[] memory c0, uint256[] memory c1, uint256 w, uint256[] memory prior)
        public
        pure
        returns (uint256[] memory v)
    {
        if (w == 0) return prior;
        v = new uint256[](c1.length);
        for (uint256 i; i < v.length; ++i) {
            v[i] = (c1[i] - c0[i]) / w;
        }
    }

    /// @notice Average void prices and the reserve for the calling market (M3 spec §5). TIE_ZONE and CORP_ACTION do not
    ///         come here (see voidFinal). Runs by DELEGATECALL, so address(this) is the market and its public views are
    ///         read by self-call. Window: a guardian void uses [createdTs, now] with c0 = 0; every other void uses
    ///         [checkpoint 0, haltTs]. w == 0 gives the prior.
    function voidOutcome(bool guardian, uint256[] memory t) public view returns (uint256[] memory v, uint256 reserve) {
        ILMSRMarket m = ILMSRMarket(address(this));
        ILMSRMarket.Config memory c = m.config();
        uint256[] memory c0;
        uint256[] memory c1;
        uint256 w;
        if (guardian) {
            c0 = new uint256[](c.n);
            (c1, w) = (m.cumulativeAt(uint64(block.timestamp)), block.timestamp - c.createdTs);
        } else {
            (uint64[2] memory ts, uint256[][2] memory cp) = m.checkpoints();
            (c0, c1, w) = (cp[0], m.cumulativeAt(c.haltTs), c.haltTs - ts[0]);
        }
        v = voidPrices(c0, c1, w, c.priorWad);
        reserve = voidReserve(t, v);
    }

    /// @notice Computes the void outcome for the calling market, writes the void prices into its storage array and
    ///         checks who may void and when, emits Voided (by DELEGATECALL, so the event comes from the market). Returns the reserve.
    function voidFinal(uint8 reason, uint256[8] storage x, uint256[8] storage x0, uint64[8] storage vs)
        public
        returns (uint256 reserve)
    {
        checkVoid(reason, msg.sender); // msg.sender is the market's caller under DELEGATECALL
        uint256 n = ILMSRMarket(address(this)).config().n;
        uint256[] memory t = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            t[i] = (x[i] - x0[i]) / 1e12;
        }
        uint256[] memory v;
        if (reason == TIE_ZONE || reason == CORP_ACTION) {
            // Both can be foreseen, and a pushed average would be paid. A tie is common, and in a small market one
            // trader can hold the price of the last hour at little cost. Ex-dates are public, and once the token shows
            // its step nobody can trade a push back. No trade moves the opening prices. The pool gets its whole budget
            // back: the cost function is convex and priorWad is its slope at the start, so buyers have paid at least
            // Σ t_i · priorWad_i, and each trade leaves a spare unit for the reserve's rounding.
            v = ILMSRMarket(address(this)).config().priorWad;
            reserve = voidReserve(t, v);
        } else {
            (v, reserve) = voidOutcome(reason == 9, t);
        }
        for (uint256 i; i < v.length; ++i) {
            vs[i] = uint64(v[i]); // each ≤ 1e18 < 2^64
        }
        emit ILMSRMarket.Voided(reason, v);
    }

    /// @notice One account's void payout before its fee refund: Σ_i floor(sh_i · v_i / 1e18).
    function voidOwed(uint256[] memory sh, uint256[] memory v) public pure returns (uint256 owed) {
        for (uint256 i; i < sh.length; ++i) {
            owed += FixedPointMathLib.mulDiv(sh[i], v[i], 1e18);
        }
    }

    /// @notice Share payout and fee refund owed to `a` by the calling market (M3 spec §6), read by self-call under
    ///         DELEGATECALL. Resolved: the winning shares, no fee refund. Voided: Σ floor(sh_i · v_i / 1e18) plus the
    ///         fees `a` paid.
    function owedOf(address a) internal view returns (uint256 owed, uint256 fees) {
        ILMSRMarket m = ILMSRMarket(address(this));
        (uint8 winner,, uint256[] memory v) = m.finalInfo();
        if (v.length == 0) return (m.shares(a, winner), 0);
        uint256[] memory sh = new uint256[](v.length);
        for (uint256 i; i < sh.length; ++i) {
            sh[i] = m.shares(a, uint8(i));
        }
        return (voidOwed(sh, v), m.feesPaid(a));
    }

    /// @notice The sweep for the calling market, by DELEGATECALL: sends cash above the reserve to the pool (a refused
    ///         transfer reverts the whole sweep), reports the budget and the last worst/best cash to the pool, emits
    ///         Swept (M3 spec §7).
    function sweepFinal(uint256 feesPulled, uint256[8] storage x, uint256[8] storage x0) public {
        ILMSRMarket m = ILMSRMarket(address(this));
        if (m.state() == ILMSRMarket.State.Trading) revert ILMSRMarket.NotFinal();
        address pool = IMarketSelf(address(m)).pool();
        uint256 c = m.cash();
        uint256 reserve = m.liability(); // the reserve once final
        uint256 returned = c > reserve ? c - reserve : 0;
        uint256 hi;
        uint256 lo = type(uint256).max;
        for (uint256 i; i < m.config().n; ++i) {
            uint256 t = (x[i] - x0[i]) / 1e12;
            if (t > hi) hi = t;
            if (t < lo) lo = t;
        }
        if (returned != 0) IMarketSelf(address(m)).USDG().safeTransfer(pool, returned);
        IHousePool(pool).onSweep(m.config().budget, returned, c - hi, c - lo);
        emit ILMSRMarket.Swept(returned, feesPulled);
    }

    /// @notice Pays `a` what the calling market owes it, by DELEGATECALL, and marks it claimed. Returns the share payout
    ///         and the fee refund paid, or (0, 0) when nothing is owed, `a` already claimed, or the transfer was refused
    ///         (frozen account, paused token): then it emits ClaimDeferred and leaves `a` unclaimed, so one account never
    ///         blocks claimMany. USDG is a fixed token, assumed to make no call back during a transfer (security/triage.md,
    ///         known issue "USDG issuer controls"). The market moves its own totals.
    function claimFor(address a, mapping(address => bool) storage claimed)
        internal
        returns (uint256 owed, uint256 fees)
    {
        if (ILMSRMarket(address(this)).state() == ILMSRMarket.State.Trading) {
            revert ILMSRMarket.NotFinal();
        }
        if (claimed[a]) return (0, 0);
        (owed, fees) = owedOf(a);
        uint256 paid = owed + fees;
        if (paid == 0) return (0, 0);
        claimed[a] = true;
        (bool ok, bytes memory ret) =
            IMarketSelf(address(this)).USDG().call(abi.encodeWithSelector(0xa9059cbb, a, paid));
        // Non-reverting success check: an empty return, or a first word equal to 1. Malformed data defers the claim.
        bool good = ok;
        if (ok && ret.length != 0) {
            good = false;
            if (ret.length >= 32) {
                uint256 word;
                assembly ("memory-safe") {
                    word := mload(add(ret, 32))
                }
                good = word == 1;
            }
        }
        if (!good) {
            claimed[a] = false;
            emit ILMSRMarket.ClaimDeferred(a, paid);
            return (0, 0);
        }
        emit ILMSRMarket.Claimed(a, paid);
    }

    /// @notice `claimFor` over a list; returns the totals paid.
    function claimBatch(address[] memory accounts, mapping(address => bool) storage claimed)
        public
        returns (uint256 owed, uint256 fees)
    {
        for (uint256 i; i < accounts.length; ++i) {
            (uint256 o, uint256 f) = claimFor(accounts[i], claimed);
            owed += o;
            fees += f;
        }
    }

    /// @notice What `a` could claim now: zero before final or once claimed.
    function claimableOf(address a, mapping(address => bool) storage claimed) public view returns (uint256) {
        if (ILMSRMarket(address(this)).state() == ILMSRMarket.State.Trading || claimed[a]) return 0;
        (uint256 owed, uint256 fees) = owedOf(a);
        return owed + fees;
    }

    /// @notice Sends the calling market's fee escrow to its router, by DELEGATECALL. Only the router, only when Resolved.
    ///         The market zeroes feeEscrow and counts the pull afterwards (the caller holds the reentrancy guard).
    function pullFeesTo() public returns (uint256 amount) {
        ILMSRMarket m = ILMSRMarket(address(this));
        address router = IMarketSelf(address(m)).router();
        if (msg.sender != router) revert ILMSRMarket.NotRouter();
        if (m.state() != ILMSRMarket.State.Resolved) revert ILMSRMarket.NotResolved();
        amount = m.feeEscrow();
        if (amount != 0) IMarketSelf(address(m)).USDG().safeTransfer(router, amount);
    }

    /// @notice What a voided market keeps back for share claims: Σ_i ceil(t_i · v_i / 1e18) ≥ Σ_accounts voidOwed.
    function voidReserve(uint256[] memory t, uint256[] memory v) public pure returns (uint256 r) {
        for (uint256 i; i < t.length; ++i) {
            r += FixedPointMathLib.mulDivUp(t[i], v[i], 1e18);
        }
    }

    /// @notice Who may void, and when (M3 spec §4, Chainlink settlement spec §9). GUARDIAN (9) only from the factory
    ///         before the halt; TIE_ZONE, CORP_ACTION, ORACLE_PAUSED, NO_PRICE, BAD_PRICE and STALE (3–6, 8, 10) only
    ///         from the oracle at or after haltTs; 0, the retired CONF_WIDE, DIVERGENCE and NO_OPEN (1, 2, 7) and
    ///         anything above 10 revert BadReason.
    function checkVoid(uint8 reason, address caller) internal view {
        ILMSRMarket m = ILMSRMarket(address(this));
        uint64 haltTs = m.config().haltTs;
        if (reason == 9) {
            if (caller != IMarketSelf(address(m)).factory()) revert ILMSRMarket.NotFactory();
            if (block.timestamp >= haltTs) revert ILMSRMarket.Halted();
            return;
        }
        if (caller != IMarketSelf(address(m)).oracle()) revert ILMSRMarket.NotOracle();
        if (reason < 3 || reason == 7 || reason > 10) revert ILMSRMarket.BadReason();
        if (block.timestamp < haltTs) revert ILMSRMarket.TooEarly();
    }

    function _checkEdges(ILMSRMarket.Config calldata c, uint256 n) private pure {
        uint256 len = c.edges.length;
        if (c.kind == IMarketFactory.Kind.ABOVE) {
            if (n != 2 || len != 1) revert ILMSRMarket.BadConfig();
        } else if (c.kind != IMarketFactory.Kind.RANGE || len != n - 1) {
            revert ILMSRMarket.BadConfig(); // UPDOWN is reserved (Chainlink settlement spec C11)
        }
        for (uint256 i; i < len; ++i) {
            if (c.edges[i] <= 0 || (i != 0 && c.edges[i] <= c.edges[i - 1])) revert ILMSRMarket.BadConfig();
        }
    }
}
