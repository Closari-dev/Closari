// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

/// @notice Test-only smart account for the API's stake-link test (EIP-1271): valid when `owner` signed the hash.
contract MockERC1271 {
    address public immutable owner;

    constructor(address owner_) {
        owner = owner_;
    }

    function isValidSignature(bytes32 hash, bytes calldata sig) external view returns (bytes4) {
        if (sig.length != 65) return 0xffffffff;
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        return ecrecover(hash, v, r, s) == owner ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}

/// @notice Test-only smart account that burns far more than the API's 300,000-gas ERC-1271 allowance before it
///         answers like `MockERC1271`: the API must refuse its stake link.
contract MockERC1271GasHeavy {
    address public immutable owner;

    constructor(address owner_) {
        owner = owner_;
    }

    function isValidSignature(bytes32 hash, bytes calldata sig) external view returns (bytes4) {
        bytes32 acc = hash;
        for (uint256 i = 0; i < 20_000; i++) {
            acc = keccak256(abi.encode(acc, i));
        }
        if (sig.length != 65 || acc == bytes32(0)) return 0xffffffff;
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        return ecrecover(hash, v, r, s) == owner ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}
