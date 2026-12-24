// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {IHousePool} from "./interfaces/IHousePool.sol";
import {ILMSRMarket} from "./interfaces/ILMSRMarket.sol";
import {IUSDG} from "./interfaces/external/IUSDG.sol";
import {TryTransfer} from "./lib/TryTransfer.sol";
import {ERC20} from "solady/tokens/ERC20.sol";
import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";
import {ReentrancyGuardTransient} from "solady/utils/ReentrancyGuardTransient.sol";
import {SafeCastLib} from "solady/utils/SafeCastLib.sol";
import {SafeTransferLib} from "solady/utils/SafeTransferLib.sol";

/// @dev The guardian lives in the factory; IMarketFactory does not declare the getter.
interface IPoolGuardian {
    function guardian() external view returns (address);
}

/// @notice The single USDG house pool (M7 spec §3, Backend §3.7). LPs hold a plain ERC-20 share ("CLSR-LP"). The pool
///         keeps its own ledger and never prices off `balanceOf`, so donations change nothing. Two prices:
///         `navInstant = freeCash + Σ worst` for instant exits, caps and the queue; `navDeposit = freeCash + Σ best`
///         for deposits. Markets may call it only if `allocate` funded them (its own registry); it subtracts its own
///         stored marks at the sweep. A refused queue payout is kept owed (`owedWithdrawal`); a refused instant exit
///         reverts.
contract HousePool is IHousePool, ERC20, ReentrancyGuardTransient {
    using SafeTransferLib for address;

    struct MarketInfo {
        uint128 worst; // cash − max t, base units (≥ 0 by I1′)
        uint128 best; // cash − min t
        uint128 budget; // non-zero once registered; kept after the sweep
        bool live;
        bool traded;
    }

    struct Request {
        address owner;
        uint64 requestedAt;
        address receiver;
        uint256 shares;
    }

    error ZeroAddress();
    /// @notice The sweeping market is resolved and its fees are not yet distributed: `FeeRouter.distribute` it first.
    error FeesFirst();
    /// @notice Deposits are closed to everybody but `depositor`, or nobody holds shares. bookTransfer uses it too.
    ///         Declared here, like the errors below, because IHousePool is frozen.
    error NotDepositor();
    /// @notice With this deposit the pool would be worth more than `depositCap`.
    error DepositCapReached();
    /// @notice The request is worth less than MIN_REQUEST: withdrawInstant takes any amount.
    error RequestTooSmall();
    error NotGuardian();
    /// @notice bookTransfer: fewer than MIN_SHARES_TO_BOOK shares exist, so the dead shares, which nobody owns, would
    ///         take a real part of the money for good. Deposit, then book.
    error TooFewShares();
    /// @notice USDG that reached the pool by a plain transfer now counts as its cash. No shares were minted.
    event TransferBooked(uint256 amount);
    event DepositCapSet(uint256 cap);

    bytes32 public constant DEPOSIT_TYPEHASH =
        keccak256("ClosariDeposit(address from,uint256 assets,address receiver,uint256 minShares,bytes32 salt)");
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 public constant DEAD_SHARES = 1_000;
    uint256 public constant MIN_SHARES_TO_BOOK = 1e6; // the dead shares are then at most 0.1%
    uint64 public constant FREEZE_BEFORE_HALT = 1_800;
    uint64 public constant QUEUE_MATURITY = 24 hours;
    /// @dev Listing waits for every matured request (maturedQueuePending), so dust in the queue would hold it up at the
    ///      cost of whoever processes it.
    uint256 public constant MIN_REQUEST = 10e6;
    /// @dev One market may take up to 5% of the pool. Kept when the pool opened to others (C44): a small pool needs it,
    ///      and what a market can lose is its budget.
    uint16 public constant MAX_BUDGET_BPS_CAP = 500;
    uint16 public constant MAX_RESERVED_BPS_CAP = 5_000;
    uint16 public constant EXIT_FEE_BPS_CAP = 100;
    uint256 internal constant BPS = 10_000;

    address public immutable USDG;
    address public immutable router;
    address public immutable factory;
    address public immutable timelock;
    /// @notice The team's address: it deposits without a limit, and only it books transfers. Set at deployment.
    address public immutable depositor;
    /// @notice Others may deposit while the pool's value for deposits, theirs included, is at most this. 0: closed.
    uint256 public depositCap;

    uint256 public freeCash;
    uint256 public reserved;
    uint256 public sumWorst;
    uint256 public sumBest;
    uint256 public queuedShares;
    uint256 public owedTotal;
    uint64 public freezeFrom;
    uint64 public windowOpenedAt;
    uint64 internal _tradedLive;
    uint16 internal _maxBudgetBps;
    uint16 internal _maxReservedBps;
    uint16 internal _exitFeeBps;
    uint256 public queueHead;
    uint256 public queueTail;
    mapping(address => MarketInfo) public marketInfo;
    mapping(uint256 => Request) public requests;
    mapping(address => uint256) public owedWithdrawal;

    modifier onlyTimelock() {
        if (msg.sender != timelock) revert NotTimelock();
        _;
    }

    constructor(address usdg, address router_, address factory_, address timelock_, address depositor_) {
        if (
            usdg == address(0) || router_ == address(0) || factory_ == address(0) || timelock_ == address(0)
                || depositor_ == address(0)
        ) revert ZeroAddress();
        USDG = usdg;
        router = router_;
        factory = factory_;
        timelock = timelock_;
        depositor = depositor_;
        freezeFrom = type(uint64).max;
        windowOpenedAt = uint64(block.timestamp);
        _setLimits(75, 4_000, 25);
    }

    function _useTransientReentrancyGuardOnlyOnMainnet() internal pure override returns (bool) {
        return false; // 4663 supports TSTORE
    }

    // ------------------------------------------------------------------ LP share metadata

    function name() public pure override returns (string memory) {
        return "Closari LP";
    }

    function symbol() public pure override returns (string memory) {
        return "CLSR-LP";
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function _constantNameHash() internal pure override returns (bytes32) {
        return keccak256("Closari LP");
    }

    /// @dev Plain, revocable allowances: Permit2 gets no built-in infinite allowance.
    function _givePermit2InfiniteAllowance() internal pure override returns (bool) {
        return false;
    }

    // ------------------------------------------------------------------ LP side

    function deposit(uint256 assets, address receiver, uint256 minShares)
        external
        nonReentrant
        returns (uint256 shares)
    {
        _checkDepositor(msg.sender, assets);
        shares = _deposit(assets, receiver, minShares);
        USDG.safeTransferFrom(msg.sender, address(this), assets);
        emit Deposit(msg.sender, receiver, assets, shares);
    }

    /// @dev The USDG authorisation nonce binds the whole intent, so a relayer cannot change the receiver, the minimum
    ///      shares, the amount or the salt without breaking the signature (Backend §3.7 audit fix).
    function depositWithAuthorization(
        address from,
        uint256 assets,
        address receiver,
        uint256 minShares,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 salt,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external nonReentrant returns (uint256 shares) {
        _checkDepositor(from, assets); // whoever relays it
        shares = _deposit(assets, receiver, minShares);
        bytes32 nonce = _depositNonce(from, assets, receiver, minShares, salt);
        _receive(from, assets, validAfter, validBefore, nonce, v, r, s);
        emit Deposit(from, receiver, assets, shares);
    }

    function withdrawInstant(uint256 shares, address receiver, uint256 minAssets)
        external
        nonReentrant
        returns (uint256 assets)
    {
        if (shares == 0) revert ZeroAmount();
        if (receiver == address(0)) revert ZeroAddress();
        uint256 gross = FixedPointMathLib.mulDiv(shares, navInstant(), totalSupply());
        uint256 fee = FixedPointMathLib.mulDivUp(gross, _exitFeeBps, BPS);
        assets = gross - fee;
        uint256 q = queuedAssetsEstimate();
        // Queued withdrawals rank ahead: a queue estimate above freeCash leaves nothing for instant exits.
        if (assets > (freeCash > q ? freeCash - q : 0)) revert InsufficientFreeCash();
        if (assets < minAssets) revert Slippage();
        _burn(msg.sender, shares);
        freeCash -= assets; // the exit fee stays in the pool
        // The caller picked the receiver and can retry: a refused payout reverts the exit, nothing is deferred.
        if (assets != 0) _send(receiver, assets);
        emit WithdrawInstant(msg.sender, receiver, shares, assets, fee);
    }

    /// @dev The shares move into the pool and stay in totalSupply until processed, so the queue is priced with
    ///      everyone else. Requests cannot be cancelled. MIN_REQUEST has no exception for a whole balance: with one,
    ///      dust could be spread over many addresses. Less than that leaves by withdrawInstant.
    function requestWithdraw(uint256 shares, address receiver) external nonReentrant returns (uint256 id) {
        if (shares == 0) revert ZeroAmount();
        if (receiver == address(0)) revert ZeroAddress();
        _transfer(msg.sender, address(this), shares);
        if (FixedPointMathLib.mulDiv(shares, navInstant(), totalSupply()) < MIN_REQUEST) revert RequestTooSmall();
        id = queueTail++;
        requests[id] =
            Request({owner: msg.sender, requestedAt: uint64(block.timestamp), receiver: receiver, shares: shares});
        queuedShares += shares;
        emit WithdrawQueued(id, msg.sender, shares);
    }

    /// @dev Anyone, only while no traded market is live: then every live market is untraded and navInstant is exact.
    ///      Oldest first, and only matured requests: made before the window opened, or at least QUEUE_MATURITY ago.
    ///      So a queued exit becomes payable only after the next traded sweep or 24 hours, and a mass queue cannot
    ///      jam. Stops at the first request that free cash cannot cover. No exit fee. A refused payout is kept owed,
    ///      so a frozen receiver never blocks the queue.
    function processQueue(uint256 maxItems) external nonReentrant {
        if (_tradedLive != 0) revert MarketsTrading();
        uint256 head = queueHead;
        uint256 end = queueTail;
        for (uint256 i = 0; i < maxItems && head < end; ++i) {
            Request memory q = requests[head];
            if (!_matured(q.requestedAt)) break; // FIFO with non-decreasing requestedAt: the rest are not matured
            uint256 assets = FixedPointMathLib.mulDiv(q.shares, navInstant(), totalSupply());
            if (assets > freeCash) break;
            delete requests[head];
            queueHead = ++head;
            _burn(address(this), q.shares);
            queuedShares -= q.shares;
            freeCash -= assets;
            _pay(q.receiver, assets);
            emit WithdrawProcessed(head - 1, assets);
        }
    }

    /// @dev Anyone may push a deferred payout to its receiver, so a receiver contract that cannot call the pool is
    ///      still paid. Nothing owed: returns. A transfer refused again stays owed.
    function claimWithdrawal(address receiver) external nonReentrant {
        uint256 amount = owedWithdrawal[receiver];
        if (amount == 0) return;
        owedWithdrawal[receiver] = 0;
        owedTotal -= amount;
        if (TryTransfer.tryTransfer(USDG, receiver, amount)) {
            emit WithdrawClaimed(receiver, amount);
        } else {
            _defer(receiver, amount);
        }
    }

    // ------------------------------------------------------------------ market side

    /// @dev Factory only. Every refusal is a named error (M1 obligation 3). The budget goes to the predicted market
    ///      address, which may have no code yet.
    function allocate(address market, uint256 budget) external nonReentrant {
        if (msg.sender != factory) revert NotFactory();
        if (budget == 0) revert ZeroAmount();
        if (marketInfo[market].budget != 0) revert AlreadyAllocated();
        uint256 nav = navInstant();
        if (budget * BPS > uint256(_maxBudgetBps) * nav) revert BudgetTooLarge();
        if ((reserved + budget) * BPS > uint256(_maxReservedBps) * nav) revert ReserveCapExceeded();
        if (freeCash < budget + queuedAssetsEstimate()) revert QueueFirst();
        uint128 b = SafeCastLib.toUint128(budget);
        freeCash -= budget;
        reserved += budget;
        sumWorst += budget;
        sumBest += budget;
        marketInfo[market] = MarketInfo({worst: b, best: b, budget: b, live: true, traded: false});
        _send(market, budget);
        emit Allocated(market, budget);
    }

    /// @dev Only a live market this pool funded. Runs inside the market's trade (the market holds its own guard); the
    ///      only external call is the one-time `config()` view on the calling market.
    function onMark(int256 dWorst, int256 dBest) external nonReentrant {
        MarketInfo storage mi = marketInfo[msg.sender];
        if (!mi.live) revert NotMarket();
        if (!mi.traded) {
            // validateConfig guarantees haltTs > RAMP_WINDOW (1,800 s), so this cannot underflow.
            uint64 from = ILMSRMarket(msg.sender).config().haltTs - FREEZE_BEFORE_HALT;
            mi.traded = true;
            ++_tradedLive;
            if (from < freezeFrom) freezeFrom = from;
        }
        mi.worst = SafeCastLib.toUint128(_shift(mi.worst, dWorst));
        mi.best = SafeCastLib.toUint128(_shift(mi.best, dBest));
        sumWorst = _shift(sumWorst, dWorst);
        sumBest = _shift(sumBest, dBest);
    }

    /// @dev The market transferred `returned` before calling (M3). The pool subtracts its own stored budget and marks,
    ///      not the reported ones. The last traded sweep reopens deposits and the queue window. A resolved market is
    ///      refused while its fees are still in escrow (`FeeRouter.distribute` first, anyone may call it), so every
    ///      resolved market's fees are in free cash before deposits reopen and no deposit can buy into them. A voided
    ///      market keeps its fees for the refunds and is never refused.
    function onSweep(uint256, uint256 returned, uint256, uint256) external nonReentrant {
        MarketInfo storage mi = marketInfo[msg.sender];
        if (!mi.live) revert NotMarket();
        ILMSRMarket m = ILMSRMarket(msg.sender);
        if (m.state() == ILMSRMarket.State.Resolved && m.feeEscrow() != 0) revert FeesFirst();
        uint256 budget = mi.budget;
        mi.live = false;
        reserved -= budget;
        sumWorst -= mi.worst;
        sumBest -= mi.best;
        freeCash += returned;
        if (mi.traded && --_tradedLive == 0) {
            freezeFrom = type(uint64).max;
            windowOpenedAt = uint64(block.timestamp);
        }
        emit Swept(msg.sender, budget, returned);
    }

    /// @dev Router only; the router transfers first.
    function addFees(uint256 amount) external nonReentrant {
        if (msg.sender != router) revert NotRouter();
        freeCash += amount;
    }

    // ------------------------------------------------------------------ limits

    function setLimits(uint16 maxBudgetBps, uint16 maxReservedBps, uint16 exitFeeBps) external onlyTimelock {
        _setLimits(maxBudgetBps, maxReservedBps, exitFeeBps);
    }

    /// @notice Opens deposits to everybody up to `cap`, or closes them with 0. Withdrawals never depend on it.
    function setDepositCap(uint256 cap) external onlyTimelock {
        _setDepositCap(cap);
    }

    /// @notice The guardian closes deposits at once and cannot open them. A proposal that sets the cap and still waits
    ///         in the timelock opens them again when it is executed, unless it is cancelled.
    function closeDeposits() external {
        if (msg.sender != IPoolGuardian(factory).guardian()) revert NotGuardian();
        _setDepositCap(0);
    }

    function limits() external view returns (uint16, uint16, uint16) {
        return (_maxBudgetBps, _maxReservedBps, _exitFeeBps);
    }

    // ------------------------------------------------------------------ views

    function navInstant() public view returns (uint256) {
        return freeCash + sumWorst;
    }

    function navDeposit() public view returns (uint256) {
        return freeCash + sumBest;
    }

    function queuedAssetsEstimate() public view returns (uint256) {
        uint256 supply = totalSupply();
        return supply == 0 ? 0 : FixedPointMathLib.mulDiv(queuedShares, navInstant(), supply);
    }

    function maturedQueuePending() external view returns (bool) {
        uint256 head = queueHead;
        return head < queueTail && _matured(requests[head].requestedAt);
    }

    function tradedLiveMarkets() external view returns (uint256) {
        return _tradedLive;
    }

    // ------------------------------------------------------------------ internals

    /// @dev While markets are open the cap is held against the best case, as the price is, so open trades can only make
    ///      the room smaller. A pool without a holder, only the dead shares at most, starts with the depositor.
    function _checkDepositor(address from, uint256 assets) internal view {
        if (from == depositor) return;
        uint256 cap = depositCap;
        if (cap == 0 || totalSupply() <= DEAD_SHARES) revert NotDepositor();
        if (assets > cap || navDeposit() > cap - assets) revert DepositCapReached();
    }

    function _deposit(uint256 assets, address receiver, uint256 minShares) internal returns (uint256 shares) {
        if (assets == 0) revert ZeroAmount();
        if (receiver == address(0)) revert ZeroAddress();
        if (_tradedLive != 0 && block.timestamp >= freezeFrom) revert DepositsFrozen();
        uint256 supply = totalSupply();
        if (supply == 0) {
            if (assets <= DEAD_SHARES) revert FirstDepositTooSmall();
            _mint(DEAD, DEAD_SHARES);
            shares = assets - DEAD_SHARES;
        } else {
            uint256 nav = navDeposit();
            if (nav == 0) revert PoolInsolvent();
            shares = FixedPointMathLib.mulDiv(assets, supply, nav);
        }
        if (shares == 0 || shares < minShares) revert Slippage();
        freeCash += assets;
        _mint(receiver, shares);
    }

    /// @notice Only the depositor. Books USDG that reached the pool by a plain transfer, which does not count by
    ///         itself. Nothing to book reverts ZeroAmount.
    /// @dev Mints no shares: the money goes to the shares that exist, queued ones included, so it needs no freeze and
    ///      nobody gains a claim by it. Budgets are out in the markets and payouts still owed are left out, so what is
    ///      above both was never counted. The cash never goes down here, not even if USDG's issuer took a balance.
    function bookTransfer() external nonReentrant returns (uint256 amount) {
        if (msg.sender != depositor) revert NotDepositor();
        if (totalSupply() < MIN_SHARES_TO_BOOK) revert TooFewShares();
        uint256 counted = freeCash + owedTotal;
        uint256 balance = IUSDG(USDG).balanceOf(address(this));
        if (balance <= counted) revert ZeroAmount();
        amount = balance - counted;
        freeCash += amount;
        emit TransferBooked(amount);
    }

    function _depositNonce(address from, uint256 assets, address receiver, uint256 minShares, bytes32 salt)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(DEPOSIT_TYPEHASH, from, assets, receiver, minShares, salt));
    }

    function _receive(
        address from,
        uint256 assets,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) internal {
        IUSDG(USDG).receiveWithAuthorization(from, address(this), assets, validAfter, validBefore, nonce, v, r, s);
    }

    /// @dev Transfers or reverts, bubbling the token's raw revert data: in `allocate` an out-of-gas transfer stays
    ///      empty, so the factory reverts the whole listing (AllocationFailed) instead of skipping the market (M1
    ///      obligation 3). A transfer that returns false reverts TransferFailed.
    function _send(address to, uint256 amount) internal {
        (bool ok, bytes memory ret) = USDG.call(abi.encodeCall(IUSDG.transfer, (to, amount)));
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
        if (ret.length != 0 && (ret.length < 32 || abi.decode(ret, (uint256)) != 1)) {
            revert SafeTransferLib.TransferFailed();
        }
    }

    /// @dev Pays, or keeps the amount owed when USDG refuses: the queue never reverts for it.
    function _pay(address to, uint256 amount) internal {
        if (amount == 0) return;
        if (TryTransfer.tryTransfer(USDG, to, amount)) return;
        _defer(to, amount);
    }

    function _defer(address to, uint256 amount) internal {
        owedWithdrawal[to] += amount;
        owedTotal += amount;
        emit WithdrawDeferred(to, amount);
    }

    function _setLimits(uint16 maxBudgetBps, uint16 maxReservedBps, uint16 exitFeeBps) internal {
        if (maxBudgetBps > MAX_BUDGET_BPS_CAP || maxReservedBps > MAX_RESERVED_BPS_CAP || exitFeeBps > EXIT_FEE_BPS_CAP)
        {
            revert BadLimits();
        }
        (_maxBudgetBps, _maxReservedBps, _exitFeeBps) = (maxBudgetBps, maxReservedBps, exitFeeBps);
        emit LimitsSet(maxBudgetBps, maxReservedBps, exitFeeBps);
    }

    function _setDepositCap(uint256 cap) internal {
        depositCap = cap;
        emit DepositCapSet(cap);
    }

    /// @dev The one maturity rule, shared by processQueue and maturedQueuePending.
    function _matured(uint64 requestedAt) internal view returns (bool) {
        return requestedAt < windowOpenedAt || block.timestamp >= uint256(requestedAt) + QUEUE_MATURITY;
    }

    function _shift(uint256 v, int256 d) internal pure returns (uint256) {
        return d >= 0 ? v + uint256(d) : v - uint256(-d);
    }
}
