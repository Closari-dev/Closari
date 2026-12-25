// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {LMSRMarket} from "../src/LMSRMarket.sol";
import {IExchangeCalendar} from "../src/interfaces/IExchangeCalendar.sol";
import {ILMSRMarket} from "../src/interfaces/ILMSRMarket.sol";
import {IMarketFactory} from "../src/interfaces/IMarketFactory.sol";
import {ISettlementOracle} from "../src/interfaces/ISettlementOracle.sol";
import {IStockTokenAllowList} from "../src/interfaces/IStockTokenAllowList.sol";
import {MockProxy} from "./mocks/MockProxy.sol";
import {MockStockToken} from "./mocks/MockStockToken.sol";
import {PoolFixture} from "./utils/PoolFixture.sol";
import {Vm} from "forge-std/Vm.sol";

/// @notice The logic replay (M8 spec §6.4, layer 2). The real system with one MockProxy and one mock token per ticker:
///         every token-day of a dataset is listed, settled with the round id the keeper would send, and written to
///         replay/out/<id>/solidity.jsonl in the format of apps/replay/src/types.ts (DayResult). `bun run replay compare`
///         then holds it against the TypeScript reference. It reads the dataset's own files: only the hints and the
///         settings of the profile come from `bun run replay prepare`. Skipped without REPLAY=<dataset id>;
///         `bun run replay run <id> [profile]` sets it.
contract ReplayLogicTest is PoolFixture {
    struct Day {
        string iso;
        uint32 dayId;
        uint64 closeTs;
        uint64 listedAt;
        uint64 settledAt;
    }

    struct Round {
        uint80 id;
        int256 answer;
        uint64 startedAt;
        uint64 updatedAt;
        bool written;
    }

    struct TokenState {
        uint256 multiplier;
        uint256 next;
        uint256 effectiveAt;
        bool paused;
    }

    /// @dev What the files say about one token-day. `missed`: it has no token line and must not be listed.
    struct Reads {
        bool missed;
        bool known;
        TokenState listing;
        TokenState settling;
        uint80 hint;
    }

    struct Asset {
        string ticker;
        MockStockToken token;
        MockProxy feed;
        Round[] rounds;
        uint256 from; // every round before this one is written
        Reads[] reads; // by day
        string[] lines; // by day: the results
        uint8[] skips; // of the open day: the factory's reason per market, 0 when it was opened
        bool open; // a day is listed and not settled
        uint256 day; // its index
    }

    string internal data; // the dataset's folder
    string internal out; // the folder of its results
    string internal settings; // the profile, as JSON
    uint256 internal dayCount;

    function test_replay_writesEveryTokenDay() public virtual {
        string memory id = vm.envOr("REPLAY", string(""));
        vm.skip(bytes(id).length == 0, "no dataset: bun run replay run <id>");
        data = string.concat(vm.projectRoot(), "/../replay/datasets/", id, "/");
        string memory profile = vm.envOr("REPLAY_PROFILE", string("production"));
        out = string.concat(vm.projectRoot(), "/../replay/out/", id, "/", profile, "/");
        _replay(_same(profile, "production"), "solidity.jsonl");
    }

    /// @dev Lists and settles every day of the dataset in `data` and writes the results to `file` in `out`.
    function _replay(bool production, string memory file) internal {
        settings = vm.readFile(string.concat(out, "settings.json"));
        if (!production) _setTemplate(); // production is what the factory is deployed with
        Day[] memory day = _readDays();
        dayCount = day.length;
        _begin(day);
        Asset[] memory assets = _readAssets(day);
        for (uint256 i; i < day.length; ++i) {
            _advance(assets, day, day[i].listedAt);
            for (uint256 k; k < assets.length; ++k) {
                if (!assets[k].reads[i].missed) _listDay(assets[k], day[i], i);
            }
            _advance(assets, day, day[i].settledAt);
            for (uint256 k; k < assets.length; ++k) {
                if (assets[k].open && assets[k].day == i) _settleDay(assets[k], day[i], assets[k].reads[i].hint);
            }
        }
        _advance(assets, day, day[day.length - 1].closeTs + so.SETTLE_WINDOW() + 1);
        _write(assets, file);
    }

    // What the fork replay does in another way (test/fork/ReplayFork.t.sol).

    function _begin(Day[] memory day) internal virtual {}

    function _moveTo(uint64 ts) internal virtual {
        vm.warp(ts);
    }

    function _afterListing(address[] memory markets) internal virtual {}

    /// @dev The token and the feed of the ticker at `path` in the manifest `m`.
    function _tokenAndFeed(string memory m, string memory path) internal virtual returns (address, address) {
        MockProxy feed_ = new MockProxy(8, vm.parseJsonString(m, string.concat(path, ".ticker")));
        return (address(new MockStockToken(1e18)), address(feed_));
    }

    function _setTemplate() internal {
        int256[] memory s = vm.parseJsonIntArray(settings, ".strikeBps");
        int256[] memory e = vm.parseJsonIntArray(settings, ".edgeBps");
        int16[] memory strikeBps = new int16[](s.length);
        int16[] memory edgeBps = new int16[](e.length);
        for (uint256 i; i < s.length; ++i) {
            strikeBps[i] = int16(s[i]);
        }
        for (uint256 i; i < e.length; ++i) {
            edgeBps[i] = int16(e[i]);
        }
        vm.prank(timelock);
        factory.setTemplate(strikeBps, edgeBps);
    }

    // ------------------------------------------------------------------ the clock

    /// @dev Moves to `ts`. Each round appears on its feed only once the clock has passed its updatedAt. A day nobody could
    ///      settle ends through voidExpired as soon as its settle window is over.
    function _advance(Asset[] memory assets, Day[] memory day, uint64 ts) internal {
        _moveTo(ts);
        for (uint256 k; k < assets.length; ++k) {
            Asset memory a = assets[k];
            _writeRounds(a);
            if (!a.open || ts <= day[a.day].closeTs + so.SETTLE_WINDOW()) continue;
            so.voidExpired(address(a.token), day[a.day].dayId);
            _finishDay(a, day[a.day]);
        }
    }

    /// @dev In the order of their ids, so that a phase starts with its opening round. Rounds of a phase are in time order:
    ///      in the last phase, the one after the clock ends the search. A feed that opens after the clock's start shows its
    ///      opening round from the start, because the allow list takes no feed without an answer. Nothing is listed before.
    function _writeRounds(Asset memory a) internal virtual {
        uint256 n = a.rounds.length;
        while (a.from < n && a.rounds[a.from].written) ++a.from;
        for (uint256 j = a.from; j < n; ++j) {
            Round memory r = a.rounds[j];
            if (r.written) continue;
            if (r.updatedAt > block.timestamp) {
                if (r.id >> 64 == a.rounds[n - 1].id >> 64) break;
                continue;
            }
            r.written = true;
            a.feed.setRoundFull(r.id, r.answer, r.startedAt, r.updatedAt);
        }
        Round memory opening = a.rounds[0];
        if (!opening.written) {
            a.feed.setRoundFull(opening.id, opening.answer, opening.startedAt, opening.updatedAt);
        }
    }

    function _setToken(MockStockToken t, TokenState memory s) internal virtual {
        t.setMultiplier(s.multiplier);
        t.schedule(s.next, s.effectiveAt);
        t.setOraclePaused(s.paused);
    }

    // ------------------------------------------------------------------ one token-day

    function _listDay(Asset memory a, Day memory d, uint256 i) internal {
        _setToken(a.token, a.reads[i].listing);
        vm.recordLogs();
        vm.prank(lister);
        try factory.listDay(address(a.token), d.dayId) returns (address[] memory markets) {
            a.skips = _skips(markets.length);
            a.open = true;
            a.day = i;
            _afterListing(markets);
        } catch (bytes memory err) {
            a.lines[i] = string.concat(_head(a, d, i), ',"refused":', _quote(_errorName(err)), "}");
        }
    }

    function _settleDay(Asset memory a, Day memory d, uint80 hint) internal {
        _setToken(a.token, a.reads[a.day].settling);
        if (hint != 0) {
            vm.prank(keeper);
            try so.settleClose(address(a.token), d.dayId, hint) {
                _finishDay(a, d);
                return;
            } catch {}
        }
        _nothingSettles(a, d);
    }

    /// @dev The day stays open until voidExpired. That is right only when no round at all can settle it.
    function _nothingSettles(Asset memory a, Day memory d) internal virtual {
        for (uint256 j; j < a.rounds.length; ++j) {
            if (!a.rounds[j].written) continue;
            try so.settleClose(address(a.token), d.dayId, a.rounds[j].id) {
                revert(string.concat(a.ticker, " ", d.iso, ": a round settles the day that the hint did not"));
            } catch {}
        }
    }

    /// @dev The day is final: settles and sweeps its markets, so that the next day can be listed, and notes the result.
    function _finishDay(Asset memory a, Day memory d) internal {
        vm.prank(keeper);
        so.settleMarkets(address(a.token), d.dayId, 0, type(uint256).max);
        address[] memory markets = factory.marketsOf(address(a.token), d.dayId);
        for (uint256 i; i < markets.length; ++i) {
            if (markets[i] != address(0)) LMSRMarket(markets[i]).sweep();
        }
        a.lines[a.day] = string.concat(_head(a, d, a.day), _closeJson(a, d), _marketsJson(a, markets), "}");
        a.open = false;
    }

    /// @dev The factory's reasons for the markets it did not open, from the events of the listing just made.
    function _skips(uint256 n) internal returns (uint8[] memory reasons) {
        reasons = new uint8[](n);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] != IMarketFactory.MarketSkipped.selector) continue;
            (uint8 index, uint8 reason) = abi.decode(logs[i].data, (uint8, uint8));
            reasons[index] = reason;
        }
    }

    // ------------------------------------------------------------------ the results

    function _head(Asset memory a, Day memory d, uint256 i) internal pure returns (string memory) {
        string memory token = a.reads[i].known ? "read" : "unknown";
        return string.concat('{"ticker":', _quote(a.ticker), ',"iso":', _quote(d.iso), ',"token":', _quote(token));
    }

    function _closeJson(Asset memory a, Day memory d) internal view returns (string memory) {
        IMarketFactory.DayInfo memory info = factory.dayInfo(address(a.token), d.dayId);
        ISettlementOracle.CloseResult memory c = so.closeResult(address(a.token), d.dayId);
        require(c.final_, "a day is noted before it is final");
        string memory ref = string.concat(
            ',"reference":{"price8":',
            _quoteInt(info.refPrice8),
            ',"roundId":',
            _quoteInt(int256(uint256(info.refRoundId)))
        );
        return string.concat(
            ref,
            '},"close":{"roundId":',
            _quoteInt(int256(uint256(c.roundId))),
            ',"price8":',
            _quoteInt(c.price8),
            ',"dayVoid":',
            _quote(_voidName(uint8(c.dayVoid))),
            "}"
        );
    }

    /// @dev The ABOVE markets in template order, then the RANGE market in the last place. A template without range edges
    ///      has no such place, and the result says null.
    function _marketsJson(Asset memory a, address[] memory markets) internal view returns (string memory) {
        (int16[] memory strikes, int16[] memory edges) = factory.template();
        uint256 last = strikes.length;
        require(markets.length == last + (edges.length == 0 ? 0 : 1), "a listing has another number of places");
        string memory above;
        for (uint256 i; i < last; ++i) {
            string memory strike = markets[i] == address(0) ? _quoteInt(0) : _edges(markets[i]);
            above = string.concat(
                above, i == 0 ? "" : ",", '{"strike8":', strike, ',"outcome":', _outcome(markets[i], a.skips[i]), "}"
            );
        }
        if (edges.length == 0) return string.concat(',"above":[', above, '],"range":null');
        return string.concat(
            ',"above":[',
            above,
            '],"range":{"edges8":[',
            markets[last] == address(0) ? "" : _edges(markets[last]),
            '],"outcome":',
            _outcome(markets[last], a.skips[last]),
            "}"
        );
    }

    function _edges(address market) internal view returns (string memory s) {
        int64[] memory e = LMSRMarket(market).config().edges;
        for (uint256 i; i < e.length; ++i) {
            s = string.concat(s, i == 0 ? "" : ",", _quoteInt(e[i]));
        }
    }

    /// @dev The winner's index, or the name of the void or skip reason.
    function _outcome(address market, uint8 skip) internal view returns (string memory) {
        if (market == address(0)) return _quote(string.concat("SKIP_", vm.toString(uint256(skip))));
        (uint8 winner, uint8 reason,) = LMSRMarket(market).finalInfo();
        ILMSRMarket.State s = LMSRMarket(market).state();
        if (s == ILMSRMarket.State.Resolved) return vm.toString(uint256(winner));
        return _quote(s == ILMSRMarket.State.Voided ? _voidName(reason) : "TRADING");
    }

    function _voidName(uint8 reason) internal pure returns (string memory) {
        string[11] memory names = [
            "NONE",
            "CONF_WIDE",
            "DIVERGENCE",
            "TIE_ZONE",
            "CORP_ACTION",
            "ORACLE_PAUSED",
            "NO_PRICE",
            "NO_OPEN",
            "BAD_PRICE",
            "GUARDIAN",
            "STALE"
        ];
        return names[reason];
    }

    /// @dev The refusals that a dataset can lead to. Any other error is written as its bytes, which no reference has.
    function _errorName(bytes memory err) internal pure returns (string memory) {
        bytes4 s = bytes4(err);
        if (s == IMarketFactory.BadReferencePrice.selector) return "BadReferencePrice";
        if (s == IMarketFactory.ReferenceStale.selector) return "ReferenceStale";
        if (s == IMarketFactory.PreviousDayNotFinal.selector) return "PreviousDayNotFinal";
        if (s == IMarketFactory.CorporateActionPending.selector) return "CorporateActionPending";
        if (s == IMarketFactory.OraclePaused.selector) return "OraclePaused";
        if (s == IMarketFactory.NoMarketsOpened.selector) return "NoMarketsOpened";
        return vm.toString(err);
    }

    function _quote(string memory s) internal pure returns (string memory) {
        return string.concat('"', s, '"');
    }

    function _quoteInt(int256 v) internal pure returns (string memory) {
        return _quote(vm.toString(v));
    }

    function _write(Asset[] memory assets, string memory file) internal {
        string memory path = string.concat(out, file);
        vm.writeFile(path, "");
        for (uint256 k; k < assets.length; ++k) {
            for (uint256 i; i < dayCount; ++i) {
                if (assets[k].reads[i].missed) continue;
                require(bytes(assets[k].lines[i]).length != 0, "a token-day has no result");
                vm.writeLine(path, assets[k].lines[i]);
            }
        }
    }

    // ------------------------------------------------------------------ the files

    /// @dev Puts every session of the dataset into the calendar and returns the listed days. The clock starts at the open
    ///      of the earliest session.
    function _readDays() internal returns (Day[] memory day) {
        string memory s = vm.readFile(string.concat(data, "sessions.json"));
        uint256 n;
        while (vm.keyExistsJson(s, string.concat(_at(n), ".dayId"))) ++n;
        uint32[] memory ids = new uint32[](n);
        IExchangeCalendar.Session[] memory all = new IExchangeCalendar.Session[](n);
        uint256 listed;
        for (uint256 i; i < n; ++i) {
            ids[i] = uint32(vm.parseJsonUint(s, string.concat(_at(i), ".dayId")));
            all[i].openTs = uint64(vm.parseJsonUint(s, string.concat(_at(i), ".openTs")));
            all[i].closeTs = uint64(vm.parseJsonUint(s, string.concat(_at(i), ".closeTs")));
            if (vm.parseJsonBool(s, string.concat(_at(i), ".listed"))) ++listed;
        }
        vm.warp(all[0].openTs);
        vm.prank(timelock);
        calendar.setSessions(ids, all);

        day = new Day[](listed);
        string memory b = vm.readFile(string.concat(data, "blocks.json"));
        uint256 k;
        for (uint256 i; i < n; ++i) {
            if (!vm.parseJsonBool(s, string.concat(_at(i), ".listed"))) continue;
            day[k].iso = vm.parseJsonString(s, string.concat(_at(i), ".iso"));
            require(_same(day[k].iso, vm.parseJsonString(b, string.concat(_at(k), ".iso"))), "blocks.json: other days");
            (day[k].dayId, day[k].closeTs) = (ids[i], all[i].closeTs);
            day[k].listedAt = uint64(vm.parseJsonUint(b, string.concat(_at(k), ".listing.ts")));
            day[k].settledAt = uint64(vm.parseJsonUint(b, string.concat(_at(k), ".settlement.ts")));
            ++k;
        }
    }

    /// @dev One token and one feed per ticker, on the allow list with the dataset's tick and tie band, and a pool large
    ///      enough that it refuses no market.
    function _readAssets(Day[] memory day) internal returns (Asset[] memory assets) {
        string memory m = vm.readFile(string.concat(data, "manifest.json"));
        uint256 n;
        while (vm.keyExistsJson(m, string.concat(".tickers", _index(n)))) ++n;
        assets = new Asset[](n);
        usdg.mint(seeder, SEED * n);
        vm.startPrank(seeder);
        usdg.approve(address(hp), SEED * n);
        hp.deposit(SEED * n, seeder, 0);
        vm.stopPrank();
        for (uint256 k; k < n; ++k) {
            string memory p = string.concat(".tickers", _index(k));
            Asset memory a = assets[k];
            a.ticker = vm.parseJsonString(m, string.concat(p, ".ticker"));
            (address token, address feed_) = _tokenAndFeed(m, p);
            (a.token, a.feed) = (MockStockToken(token), MockProxy(feed_));
            a.rounds = _readRounds(a.ticker);
            a.reads = _readTokenDays(a.ticker, day);
            a.lines = new string[](day.length);
            _writeRounds(a); // setAsset needs a live answer: phase 1's opening round
            IStockTokenAllowList.Asset memory asset = _asset(true, uint96(vm.parseJsonUint(settings, ".budget")));
            asset.volBps = uint16(vm.parseJsonUint(settings, string.concat(".volBps.", a.ticker)));
            asset.clFeed = address(a.feed);
            asset.tickPrice8 = uint32(vm.parseJsonUint(m, string.concat(p, ".tickPrice8")));
            asset.tieBandBps = uint16(vm.parseJsonUint(m, string.concat(p, ".tieBandBps")));
            vm.prank(timelock);
            allowList.setAsset(address(a.token), asset);
        }
    }

    function _readRounds(string memory ticker) internal view returns (Round[] memory r) {
        string[] memory l = _lines(string.concat(data, "chainlink/", ticker, ".jsonl"));
        r = new Round[](l.length);
        for (uint256 j; j < l.length; ++j) {
            r[j].id = uint80(vm.parseJsonUint(l[j], ".roundId"));
            r[j].answer = vm.parseJsonInt(l[j], ".answer");
            r[j].startedAt = uint64(vm.parseJsonUint(l[j], ".startedAt"));
            r[j].updatedAt = uint64(vm.parseJsonUint(l[j], ".updatedAt"));
        }
    }

    /// @dev Token lines and hints name their day, and both leave out the missed ones.
    function _readTokenDays(string memory ticker, Day[] memory day) internal view returns (Reads[] memory r) {
        string[] memory t = _lines(string.concat(data, "tokens/", ticker, ".jsonl"));
        string[] memory h = _lines(string.concat(out, "hints.jsonl"));
        r = new Reads[](day.length);
        for (uint256 i; i < day.length; ++i) {
            r[i].missed = true;
            for (uint256 j; j < t.length; ++j) {
                if (!_same(vm.parseJsonString(t[j], ".iso"), day[i].iso)) continue;
                r[i].missed = false;
                // When either read is missing, both replays go on with a token that does nothing.
                r[i].known = vm.keyExistsJson(t[j], ".listing.uiMultiplier")
                    && vm.keyExistsJson(t[j], ".settlement.uiMultiplier");
                r[i].listing = r[i].known ? _state(t[j], ".listing") : TokenState(1e18, 1e18, 0, false);
                r[i].settling = r[i].known ? _state(t[j], ".settlement") : TokenState(1e18, 1e18, 0, false);
            }
            if (!r[i].missed) r[i].hint = _hint(h, ticker, day[i].iso);
        }
    }

    function _state(string memory line, string memory at) internal pure returns (TokenState memory s) {
        s.multiplier = vm.parseJsonUint(line, string.concat(at, ".uiMultiplier"));
        s.next = vm.parseJsonUint(line, string.concat(at, ".newUIMultiplier"));
        s.effectiveAt = vm.parseJsonUint(line, string.concat(at, ".effectiveAt"));
        s.paused = vm.parseJsonBool(line, string.concat(at, ".oraclePaused"));
    }

    function _hint(string[] memory h, string memory ticker, string memory iso) internal pure returns (uint80) {
        for (uint256 j; j < h.length; ++j) {
            if (!_same(vm.parseJsonString(h[j], ".ticker"), ticker)) continue;
            if (_same(vm.parseJsonString(h[j], ".iso"), iso)) return uint80(vm.parseJsonUint(h[j], ".roundId"));
        }
        revert(string.concat(ticker, " ", iso, ": no hint, run bun run replay prepare"));
    }

    /// @dev The lines of a JSONL file, without the empty one after the last newline.
    function _lines(string memory path) internal view returns (string[] memory l) {
        string[] memory all = vm.split(vm.readFile(path), "\n");
        l = new string[](all.length - 1);
        for (uint256 i; i < l.length; ++i) {
            l[i] = all[i];
        }
    }

    function _index(uint256 i) internal pure returns (string memory) {
        return string.concat("[", vm.toString(i), "]");
    }

    function _at(uint256 i) internal pure returns (string memory) {
        return string.concat("$", _index(i));
    }

    function _same(string memory x, string memory y) internal pure returns (bool) {
        return keccak256(bytes(x)) == keccak256(bytes(y));
    }
}
