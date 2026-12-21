// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {IStockTokenAllowList} from "./interfaces/IStockTokenAllowList.sol";
import {IBeacon} from "./interfaces/external/IBeacon.sol";
import {Constants} from "./lib/Constants.sol";
import {AggregatorV3Interface} from "@chainlink/AggregatorV3Interface.sol";

/// @notice The EACAggregatorProxy views that tell a proxy from an aggregator.
interface IEACProxyShape {
    function phaseId() external view returns (uint16);
    function aggregator() external view returns (address);
    function phaseAggregators(uint16 phaseId) external view returns (address);
}

/// @notice Two-part listing check (Backend §3.2): the token is a genuine beacon proxy (codehash; the proxy embeds
///         the beacon as an immutable). The timelock maps each token to its Chainlink proxy and tie band; the
///         beacon's implementation may be upgraded by the issuer; Closari pins the beacon, not the implementation.
contract StockTokenAllowList is IStockTokenAllowList {
    address public immutable BEACON;
    bytes32 public immutable PROXY_CODEHASH;
    address public immutable timelock;

    mapping(address => Asset) internal _assets;

    constructor(address beacon, bytes32 proxyCodehash, address timelock_) {
        BEACON = beacon;
        PROXY_CODEHASH = proxyCodehash;
        timelock = timelock_;
    }

    /// @dev Fails closed: any malformed, short, dirty or gas-exhausting beacon response returns false. The 200k gas
    ///      cap leaves room for a costlier issuer beacon; this contract is immutable and must not brick listings.
    function isGenuine(address token) public view returns (bool) {
        if (token.code.length == 0 || token.codehash != PROXY_CODEHASH) return false;
        (bool ok, bytes memory ret) = BEACON.staticcall{gas: 200_000}(abi.encodeCall(IBeacon.implementation, ()));
        if (!ok || ret.length < 32) return false;
        uint256 word = abi.decode(ret, (uint256));
        if (word >> 160 != 0) return false;
        return word != 0;
    }

    function setAsset(address token, Asset calldata a) external {
        if (msg.sender != timelock) revert NotTimelock();
        if (!isGenuine(token)) revert NotGenuine(token);
        if (a.tickPrice8 == 0 || a.clFeed.code.length == 0) revert BadAsset();
        if (a.tieBandBps < Constants.MIN_TIE_BAND_BPS || a.tieBandBps > Constants.MAX_TIE_BAND_BPS) revert BadAsset();
        if (a.listed && (a.volBps < Constants.MIN_VOL_BPS || a.volBps > Constants.MAX_VOL_BPS)) revert BadAsset();
        uint8 d = AggregatorV3Interface(a.clFeed).decimals();
        if (d != 8) revert BadFeedDecimals(d);
        if (!_isProxy(a.clFeed) || !_answers(a.clFeed)) revert BadAsset();
        _assets[token] = a;
        emit AssetSet(token, a);
    }

    /// @dev A live proxy answers latestRoundData() with a positive answer; a feed with no round answers 0.
    function _answers(address feed) internal view returns (bool) {
        try AggregatorV3Interface(feed).latestRoundData() returns (uint80, int256 answer, uint256, uint256, uint80) {
            return answer > 0;
        } catch {
            return false;
        }
    }

    /// @dev The EACAggregatorProxy shape (Chainlink settlement spec C16): phaseId() and aggregator() answer non-zero and
    ///      phaseAggregators(phaseId()) is aggregator(). The 4663 aggregators answer direct reads too, so the live-answer
    ///      check alone would admit an aggregator address, whose round ids carry no phase: phase logic would break and
    ///      days would void. An aggregator has no phaseId(), so it fails here.
    function _isProxy(address feed) internal view returns (bool) {
        try IEACProxyShape(feed).phaseId() returns (uint16 p) {
            if (p == 0) return false;
            try IEACProxyShape(feed).aggregator() returns (address agg) {
                if (agg == address(0)) return false;
                return _phaseAggregatorIs(feed, p, agg);
            } catch {
                return false;
            }
        } catch {
            return false;
        }
    }

    function _phaseAggregatorIs(address feed, uint16 p, address agg) internal view returns (bool) {
        try IEACProxyShape(feed).phaseAggregators(p) returns (address current) {
            return current == agg;
        } catch {
            return false;
        }
    }

    function asset(address token) external view returns (Asset memory) {
        return _assets[token];
    }
}
