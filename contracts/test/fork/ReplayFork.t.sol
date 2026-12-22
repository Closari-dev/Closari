// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {StockTokenAllowList} from "../../src/StockTokenAllowList.sol";
import {MarketSettlement} from "../../src/lib/MarketSettlement.sol";
import {PriorMath} from "../../src/lib/PriorMath.sol";
import {ReplayLogicTest} from "../ReplayLogic.t.sol";
import {MockStockToken} from "../mocks/MockStockToken.sol";

/// @notice The fork replay (M8 spec §6.4, layer 3): the logic replay on an archive fork of chain 4663, with the real feed
///         proxies and the real stock tokens. The system is deployed once and carried along while the fork rolls to each
///         day's listing block and settling block. Nothing on the chain is written or mocked; only USDG is ours. Skipped
///         without RPC_4663_ARCHIVE and REPLAY_FORK=<folder under replay/out>; `bun run replay fork <id>` sets both.
contract ReplayForkTest is ReplayLogicTest {
    string internal rpc;
    mapping(uint64 => uint256) internal blockAt; // by the timestamp that the dataset gives the block

    function test_replay_writesEveryTokenDay() public override {
        rpc = vm.envOr("RPC_4663_ARCHIVE", string(""));
        string memory folder = vm.envOr("REPLAY_FORK", string(""));
        string memory profile = vm.envOr("REPLAY_PROFILE", string("launch"));
        vm.skip(bytes(rpc).length == 0 || bytes(folder).length == 0, "no archive RPC: bun run replay fork <id>");
        folder = string.concat(vm.projectRoot(), "/../replay/out/", folder, "/");
        data = string.concat(folder, "dataset/");
        out = string.concat(folder, profile, "/");
        _replay(_same(profile, "production"), "fork.jsonl");
    }

    /// @dev Before the fork: the allow list gets the pinned beacon and proxy code hash of the real tokens, and every
    ///      account of ours is marked to be carried along. Then the fork starts at the opening day's listing block.
    function _begin(Day[] memory day) internal override {
        string memory b = vm.readFile(string.concat(data, "blocks.json"));
        for (uint256 i; i < day.length; ++i) {
            blockAt[day[i].listedAt] = vm.parseJsonUint(b, string.concat(_at(i), ".listing.block"));
            blockAt[day[i].settledAt] = vm.parseJsonUint(b, string.concat(_at(i), ".settlement.block"));
        }

        string memory pins = vm.readFile(string.concat(vm.projectRoot(), "/deployments/4663-assets.json"));
        StockTokenAllowList real = new StockTokenAllowList(
            vm.parseJsonAddress(pins, ".beacon"), vm.parseJsonBytes32(pins, ".proxyCodehash"), timelock
        );
        vm.etch(address(allowList), address(real).code); // the fixture's list pins the mock beacon

        address[19] memory ours = [
            address(usdg),
            address(clsr),
            address(st),
            address(hp),
            address(fr),
            address(so),
            address(calendar),
            address(allowList),
            address(factory),
            address(marketImpl),
            address(PriorMath),
            address(MarketSettlement),
            timelock,
            guardian,
            lister,
            keeper,
            seeder,
            treasury,
            distributor
        ];
        for (uint256 i; i < ours.length; ++i) {
            vm.makePersistent(ours[i]);
        }
        _claimMarkets(day);
        vm.createSelectFork(rpc, blockAt[day[0].listedAt]);
    }

    /// @dev Before a contract is created, the chain is asked what stands at its address: three calls for each market. They
    ///      are our own addresses, known in advance, so they are marked as ours while there is no fork yet. One wei makes
    ///      an account known here; a market never looks at its balance.
    function _claimMarkets(Day[] memory day) internal {
        vm.deal(lister, 1);
        vm.deal(keeper, 1);
        (int16[] memory strikes,) = factory.template();
        string memory m = vm.readFile(string.concat(data, "manifest.json"));
        for (uint256 k; vm.keyExistsJson(m, string.concat(".tickers", _index(k))); ++k) {
            address token = vm.parseJsonAddress(m, string.concat(".tickers", _index(k), ".token"));
            for (uint256 i; i < day.length; ++i) {
                for (uint256 j; j <= strikes.length; ++j) {
                    address market = factory.predictMarket(token, day[i].dayId, j);
                    vm.deal(market, 1);
                    vm.makePersistent(market);
                }
            }
        }
    }

    /// @dev To the block, not only to the time. The chain's own timestamp must be the dataset's.
    function _moveTo(uint64 ts) internal override {
        if (blockAt[ts] == 0) {
            vm.warp(ts); // the end of the last settle window: only voidExpired, which reads no feed
            return;
        }
        vm.rollFork(blockAt[ts]);
        require(block.timestamp == ts, "the block has another timestamp than the dataset says");
    }

    /// @dev The next roll would forget a market that is not marked as ours.
    function _afterListing(address[] memory markets) internal view override {
        for (uint256 i; i < markets.length; ++i) {
            require(markets[i] == address(0) || vm.isPersistent(markets[i]), "a market at an unexpected address");
        }
    }

    function _tokenAndFeed(string memory m, string memory path) internal pure override returns (address, address) {
        return
            (
                vm.parseJsonAddress(m, string.concat(path, ".token")),
                vm.parseJsonAddress(m, string.concat(path, ".feed"))
            );
    }

    /// @dev The chain has its own rounds and token states.
    function _writeRounds(Asset memory a) internal override {}

    function _setToken(MockStockToken t, TokenState memory s) internal override {}

    /// @dev Trying every round of the feed would cost thousands of calls. The logic replay does it.
    function _nothingSettles(Asset memory a, Day memory d) internal override {}
}
