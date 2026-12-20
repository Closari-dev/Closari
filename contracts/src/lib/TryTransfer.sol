// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

/// @notice A token transfer that never reverts, for payouts the pool and the router must defer instead of failing
///         (M7 spec §2, "Refused payouts"). USDG is a fixed token, assumed to make no call back during a transfer:
///         see security/triage.md, known issue "USDG issuer controls".
library TryTransfer {
    /// @dev True when `token.transfer(to, amount)` succeeded and returned either nothing (and `token` has code) or a
    ///      first word equal to 1. False for a revert (frozen account, paused token, out of gas) or any other return.
    function tryTransfer(address token, address to, uint256 amount) internal returns (bool ok) {
        bytes memory ret;
        // slither-disable-next-line low-level-calls
        (ok, ret) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        if (!ok) return false;
        if (ret.length == 0) return token.code.length != 0;
        return ret.length >= 32 && abi.decode(ret, (uint256)) == 1;
    }
}
