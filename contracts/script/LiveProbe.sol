// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

/// @notice Runs a list of creations and calls and answers what each did. It is never deployed: scripts/base/live-probe.ts
///         puts its code at an unused address for the length of one `eth_call`, so that this build's contracts run against
///         the real chain without a key and without a transaction.
contract LiveProbe {
    struct Step {
        address to; // zero: create `data`
        bytes data;
    }

    struct Result {
        bool ok;
        uint256 gasUsed; // the step alone, without the 21,000 and the calldata of a transaction
        bytes ret;
    }

    /// @dev Stops after the opening failure, so nothing later runs on a state that is not there.
    function run(Step[] calldata steps) external returns (Result[] memory out) {
        out = new Result[](steps.length);
        for (uint256 i; i < steps.length; ++i) {
            bytes memory data = steps[i].data;
            uint256 g = gasleft();
            if (steps[i].to == address(0)) {
                address made;
                assembly ("memory-safe") {
                    made := create(0, add(data, 0x20), mload(data))
                }
                out[i].gasUsed = g - gasleft();
                out[i].ok = made != address(0);
                out[i].ret = abi.encode(made);
            } else {
                (bool ok, bytes memory ret) = steps[i].to.call(data);
                (out[i].gasUsed, out[i].ok, out[i].ret) = (g - gasleft(), ok, ret);
            }
            if (!out[i].ok) break;
        }
    }
}
