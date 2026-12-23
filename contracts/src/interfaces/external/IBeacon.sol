// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

interface IBeacon {
    function implementation() external view returns (address);
}
