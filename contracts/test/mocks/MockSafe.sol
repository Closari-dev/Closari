// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

/// @notice The views of a Safe multisig that the deploy reads, and `exec`, which stands for a transaction that its
///         owners signed. No signature is checked: tests and forks only. All state is in storage, so its runtime code can
///         be etched at any address and then set up with `setup`.
contract MockSafe {
    address[] internal _owners;
    uint256 internal _threshold;
    uint256 public nonce;

    function setup(address[] calldata owners, uint256 threshold) external {
        _owners = owners;
        _threshold = threshold;
    }

    function setNonce(uint256 n) external {
        nonce = n;
    }

    function getOwners() external view returns (address[] memory) {
        return _owners;
    }

    function getThreshold() external view returns (uint256) {
        return _threshold;
    }

    /// @notice Makes the calls in order, in one transaction, and counts one use. A failed call undoes all of them.
    function exec(address[] calldata to, bytes[] calldata data) external {
        require(to.length == data.length, "length");
        ++nonce;
        for (uint256 i; i < to.length; ++i) {
            (bool ok, bytes memory ret) = to[i].call(data[i]);
            if (!ok) {
                assembly {
                    revert(add(ret, 0x20), mload(ret))
                }
            }
        }
    }
}
