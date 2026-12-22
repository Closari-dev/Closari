// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

/// @notice Test helper: equal opening prices. Listed markets open at the PriorMath prior, never at this one.
library UniformPrior {
    /// @dev Sums to 1e18 exactly: outcome 0 takes the rounding dust.
    function wad(uint256 n) internal pure returns (uint256[] memory p) {
        p = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            p[i] = 1e18 / n;
        }
        p[0] += 1e18 - (1e18 / n) * n;
    }
}
