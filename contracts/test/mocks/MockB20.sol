// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

/// @notice A B20 stock token as Coinbase's answer on Base, measured on 2026-12-25. It has the ERC-8056 reads and
///         `multiplier()`, and no `oraclePaused()`: an unknown function reverts with its own selector as the data. The
///         real ones are precompiles behind a one-byte stub, so stock forge cannot run them.
contract MockB20 {
    uint256 internal _current;
    uint256 internal _next;
    uint256 public effectiveAt; // 0 while nothing was ever scheduled, as on the real tokens
    string public symbol;

    constructor(string memory symbol_, uint256 multiplier_) {
        (symbol, _current) = (symbol_, multiplier_);
    }

    /// @dev A scheduled change is computed at reading: no transaction, no event, no storage write when it comes due.
    function uiMultiplier() public view returns (uint256) {
        return effectiveAt != 0 && block.timestamp >= effectiveAt ? _next : _current;
    }

    function multiplier() external view returns (uint256) {
        return uiMultiplier();
    }

    function newUIMultiplier() external view returns (uint256) {
        return effectiveAt != 0 ? _next : _current;
    }

    function decimals() external pure returns (uint8) {
        return 8;
    }

    /// @dev What Coinbase did with NVDAc on 2026-10-01 16:47:47 and 2026-12-23 19:10:29 UTC: at once, nothing scheduled.
    function updateMultiplier(uint256 m) external {
        (_current, _next, effectiveAt) = (m, 0, 0);
    }

    /// @dev The documented way for splits.
    function updateUIMultiplier(uint256 m, uint256 at) external {
        require(at > block.timestamp, "in the past");
        (_current, _next, effectiveAt) = (uiMultiplier(), m, at);
    }

    fallback() external {
        bytes4 sel = msg.sig;
        assembly {
            mstore(0, sel)
            revert(0, 4)
        }
    }
}

/// @notice The B20 factory's two queries. `isB20` looks at the address prefix only, so it says yes to an address where
///         nothing was ever made; `isB20Initialized` does not.
contract MockB20Factory {
    mapping(address => bool) public isB20Initialized;

    function isB20(address token) external pure returns (bool) {
        return uint160(token) >> 152 == 0xb2;
    }

    function setInitialized(address token, bool v) external {
        isB20Initialized[token] = v;
    }
}

/// @notice Coinbase's oracle registry (0x3f3E8cf41cdd3b1D118c16471aB0113DfDDd5CaD), rebuilt from its code: a flag per
///         token, and the multiplier read from the token in the same call, so a token that does not answer makes it revert.
contract MockOracleRegistry {
    event OraclePausedSet(address indexed token, bool paused);

    mapping(address => bool) internal _paused;
    bool public broken;

    function getOracleParams(address token) external view returns (uint256 multiplier, bool paused) {
        require(!broken);
        return (MockB20(token).multiplier(), _paused[token]);
    }

    /// @dev The real one asks for PAUSER_ROLE.
    function setOraclePaused(address token, bool paused) external {
        _paused[token] = paused;
        emit OraclePausedSet(token, paused);
    }

    function setBroken(bool v) external {
        broken = v;
    }
}
