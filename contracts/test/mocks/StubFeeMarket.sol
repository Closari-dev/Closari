// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {ILMSRMarket} from "../../src/interfaces/ILMSRMarket.sol";
import {MockUSDG} from "./MockUSDG.sol";

/// @notice The fee surface of a market (M3 pull model): fees booked per builder, pulled once by the router.
contract StubFeeMarket {
    MockUSDG public immutable usdg;
    address public immutable router;
    uint256 public feeEscrow;
    uint256 public builderFeesTotal;
    bool public resolved = true;
    mapping(address => uint256) public feesByBuilder;

    constructor(MockUSDG usdg_, address router_) {
        usdg = usdg_;
        router = router_;
    }

    /// @dev Books `fee` as a trade would, attributed to `builder` (address(0): builderless).
    function book(address builder, uint256 fee) external {
        usdg.mint(address(this), fee);
        feeEscrow += fee;
        if (builder != address(0)) {
            feesByBuilder[builder] += fee;
            builderFeesTotal += fee;
        }
    }

    function setResolved(bool v) external {
        resolved = v;
    }

    function pullFees() external returns (uint256 amount) {
        if (msg.sender != router) revert ILMSRMarket.NotRouter();
        if (!resolved) revert ILMSRMarket.NotResolved();
        amount = feeEscrow;
        feeEscrow = 0;
        if (amount != 0) usdg.transfer(router, amount);
    }
}
