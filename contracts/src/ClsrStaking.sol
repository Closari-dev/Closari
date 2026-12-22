// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {IClsrStaking} from "./interfaces/IClsrStaking.sol";
import {ERC20} from "solady/tokens/ERC20.sol";
import {ReentrancyGuardTransient} from "solady/utils/ReentrancyGuardTransient.sol";
import {SafeCastLib} from "solady/utils/SafeCastLib.sol";
import {SafeTransferLib} from "solady/utils/SafeTransferLib.sol";

/// @notice $CLSR staking for base-fee discount tiers (M7 spec §6, Backend §3.9). Stake counts toward a tier only after
///         a 7-day warm-up; a top-up restarts the clock of the lot still warming up and never touches mature stake.
///         Unstaking is instant and takes the warming lot first. It holds tokens only: it receives no fees and pays
///         nothing. `discountBps` makes about five storage reads, well inside the market's 50,000 gas cap.
contract ClsrStaking is IClsrStaking, ReentrancyGuardTransient {
    using SafeTransferLib for address;

    error ZeroAddress();

    uint64 public constant WARMUP = 7 days;
    uint16 internal constant TIER1_BPS = 1_000;
    uint16 internal constant TIER2_BPS = 2_000;
    uint16 internal constant TIER3_BPS = 3_000;

    struct Account {
        uint128 mature;
        uint128 pending;
        uint64 pendingSince;
    }

    address public immutable token;
    address public immutable timelock;

    mapping(address => Account) internal _accounts;
    uint256[3] internal _tiers;

    constructor(address token_, address timelock_) {
        if (token_ == address(0) || timelock_ == address(0)) revert ZeroAddress();
        token = token_;
        timelock = timelock_;
    }

    function _useTransientReentrancyGuardOnlyOnMainnet() internal pure override returns (bool) {
        return false; // 4663 supports TSTORE
    }

    /// @dev Credits what arrives, measured on this contract's balance, and never more than `amount`. The launch token
    ///      comes from elsewhere: with a token that takes a cut on transfers, crediting `amount` would owe stakers
    ///      more than the contract holds, and the last one out could not unstake. What reaches the contract
    ///      beyond `amount` (a raise of all balances, a callback that sends tokens) is credited to nobody. The
    ///      account is read and written after the transfer; `nonReentrant` keeps a token callback out of `stake` and
    ///      `unstake`, and until then every view shows the old stake. The balance is read with a call that reverts
    ///      when it fails: a failed read taken as 0 would credit the staker with tokens of others.
    function stake(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        uint256 held = ERC20(token).balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = ERC20(token).balanceOf(address(this)) - held;
        if (received == 0) revert ZeroAmount();
        if (received > amount) received = amount;
        Account memory a = _settled(_accounts[msg.sender]);
        a.pending = SafeCastLib.toUint128(uint256(a.pending) + received);
        a.pendingSince = uint64(block.timestamp);
        _accounts[msg.sender] = a;
        emit Staked(msg.sender, received);
    }

    function unstake(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        Account memory a = _settled(_accounts[msg.sender]);
        uint256 p = a.pending;
        if (amount <= p) {
            a.pending = uint128(p - amount);
        } else {
            uint256 rest = amount - p;
            if (rest > a.mature) revert InsufficientStake();
            a.mature -= uint128(rest);
            a.pending = 0;
        }
        if (a.pending == 0) a.pendingSince = 0;
        _accounts[msg.sender] = a;
        token.safeTransfer(msg.sender, amount);
        emit Unstaked(msg.sender, amount);
    }

    function matureOf(address account) public view returns (uint256) {
        Account memory a = _accounts[account];
        return _warm(a) ? uint256(a.mature) + a.pending : a.mature;
    }

    function pendingOf(address account) external view returns (uint256 amount, uint64 since) {
        Account memory a = _accounts[account];
        if (a.pending == 0 || _warm(a)) return (0, 0);
        return (a.pending, a.pendingSince);
    }

    function discountBps(address account) external view returns (uint16) {
        uint256 t1 = _tiers[0];
        if (t1 == 0) return 0; // tiers unset
        uint256 m = matureOf(account);
        if (m >= _tiers[2]) return TIER3_BPS;
        if (m >= _tiers[1]) return TIER2_BPS;
        if (m >= t1) return TIER1_BPS;
        return 0;
    }

    function setTiers(uint256[3] calldata thresholds) external {
        if (msg.sender != timelock) revert NotTimelock();
        if (thresholds[0] == 0 || thresholds[0] >= thresholds[1] || thresholds[1] >= thresholds[2]) revert BadTiers();
        _tiers = thresholds;
        emit TiersSet(thresholds);
    }

    function tiers() external view returns (uint256[3] memory) {
        return _tiers;
    }

    function _warm(Account memory a) internal view returns (bool) {
        return a.pending != 0 && block.timestamp >= uint256(a.pendingSince) + WARMUP;
    }

    /// @dev Moves a lot that has finished warming up into mature stake.
    function _settled(Account memory a) internal view returns (Account memory) {
        if (_warm(a)) {
            a.mature += a.pending;
            a.pending = 0;
            a.pendingSince = 0;
        }
        return a;
    }
}
