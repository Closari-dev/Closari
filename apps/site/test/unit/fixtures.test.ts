import { describe, expect, test } from "bun:test";
import { getAddress, isAddress } from "viem";
import type {
  Account,
  ApiMarket,
  ApiMarketDetail,
  ApiTrade,
  BuilderInfo,
  BuildResponse,
  Envelope,
  ErrorBody,
  Geo,
  History,
  IntentStatus,
  Paged,
  Pool,
  Positions,
  Quote,
  RelayResponse,
  Stats,
  Status,
} from "../../src/live/api/types.ts";
import account from "../fixtures/api/account.json" with { type: "json" };
import buildEip3009 from "../fixtures/api/build-eip3009.json" with { type: "json" };
import builder from "../fixtures/api/builder.json" with { type: "json" };
import errorGeo from "../fixtures/api/error-geo.json" with { type: "json" };
import errorRelayFeeCap from "../fixtures/api/error-relay-fee-cap.json" with { type: "json" };
import geoBlocked from "../fixtures/api/geo-blocked.json" with { type: "json" };
import geoOpen from "../fixtures/api/geo-open.json" with { type: "json" };
import history from "../fixtures/api/history.json" with { type: "json" };
import intent from "../fixtures/api/intent.json" with { type: "json" };
import market from "../fixtures/api/market.json" with { type: "json" };
import markets from "../fixtures/api/markets.json" with { type: "json" };
import pool from "../fixtures/api/pool.json" with { type: "json" };
import positions from "../fixtures/api/positions.json" with { type: "json" };
import quoteBuy from "../fixtures/api/quote-buy.json" with { type: "json" };
import quoteSell from "../fixtures/api/quote-sell.json" with { type: "json" };
import relay from "../fixtures/api/relay.json" with { type: "json" };
import stats from "../fixtures/api/stats.json" with { type: "json" };
import status from "../fixtures/api/status.json" with { type: "json" };
import trades from "../fixtures/api/trades.json" with { type: "json" };

const typed = {
  // JSON imports type tuples as arrays (tieBand.zones8), hence the casts through unknown.
  markets: markets as unknown as Paged<ApiMarket>,
  market: market as unknown as Envelope<ApiMarketDetail>,
  quoteBuy: quoteBuy as Envelope<Quote>,
  quoteSell: quoteSell as Envelope<Quote>,
  history: history as Envelope<History>,
  trades: trades as Paged<ApiTrade>,
  build: buildEip3009 as Envelope<BuildResponse>,
  relay: relay as Envelope<RelayResponse>,
  intent: intent as Envelope<IntentStatus>,
  positions: positions as Envelope<Positions>,
  account: account as Envelope<Account>,
  pool: pool as Envelope<Pool>,
  builder: builder as Envelope<BuilderInfo>,
  status: status as Envelope<Status>,
  stats: stats as Envelope<Stats>,
  geoOpen: geoOpen as Envelope<Geo>,
  geoBlocked: geoBlocked as Envelope<Geo>,
  errorGeo: errorGeo as ErrorBody,
  errorRelayFeeCap: errorRelayFeeCap as ErrorBody,
};

const BIGINT_KEY = /(Wad|8|shares|gross|fee|total|amount|assets|volume|budget|Supply)$/;
const ARRAY_KEYS = new Set([
  "pricesWad",
  "lastPricesWad",
  "priorWad",
  "priceAfterWad",
  "edges8",
  "edgesShareEquivalent8",
  "voidPricesWad",
]);
const ADDRESS_KEYS = new Set(["address", "market", "owner", "depositor"]);
const INT = /^-?\d+$/;

function walk(v: unknown, key: string, visit: (k: string, v: unknown) => void): void {
  if (Array.isArray(v)) {
    for (const x of v) walk(x, key, visit);
    return;
  }
  if (v !== null && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      visit(k, x);
      walk(x, k, visit);
    }
  }
}

describe("api fixtures", () => {
  test("19 fixtures are present", () => {
    expect(Object.keys(typed)).toHaveLength(19);
  });

  test("markets: 7 NVDA (6 ABOVE, 1 RANGE) and 7 TSLA, each with its tie band", () => {
    const nvda = typed.markets.data.filter((m) => m.ticker === "NVDA");
    const tsla = typed.markets.data.filter((m) => m.ticker === "TSLA");
    expect(nvda).toHaveLength(7);
    expect(tsla).toHaveLength(7);
    expect(nvda.every((m) => m.date === "2026-11-25")).toBe(true);
    const count = (k: string) => nvda.filter((m) => m.kind === k).length;
    expect([count("ABOVE"), count("RANGE")]).toEqual([6, 1]);
    for (const m of typed.markets.data) {
      expect(m.tieBand?.bps).toBe(50);
      expect(m.tieBand?.zones8).toHaveLength(m.edges8.length);
    }
  });

  test("status reports the relay gas ceiling and the fee-cap error is typed", () => {
    expect(typed.status.data.relay.caps.maxGasPerTrade).toBe("600000");
    expect(typed.errorRelayFeeCap.error.code).toBe("RELAY_FEE_CAP");
  });

  test("market rules carry core's settlement and void sentences", async () => {
    const { settlement } = await import("@closari/core");
    for (const m of [...typed.markets.data, typed.market.data]) {
      expect(m.rule.text).toBe(settlement.CLOSE_RULE_TEXT);
      expect(m.rule.settlement).toBe(settlement.SETTLEMENT_RULE);
      expect(m.rule.void).toBe(settlement.VOID_RULE);
    }
    expect(typed.status.data.indexer.schemaVersion).toBe(4);
  });

  test("big integers are decimal strings", () => {
    for (const [name, f] of Object.entries(typed)) {
      walk(f, "", (k, v) => {
        if (ARRAY_KEYS.has(k) && Array.isArray(v)) {
          for (const x of v) expect(INT.test(String(x)) && typeof x === "string").toBe(true);
        } else if (BIGINT_KEY.test(k) && v !== null && typeof v !== "object") {
          if (!(typeof v === "string" && INT.test(v))) {
            throw new Error(`${name}.${k} is not a decimal string: ${String(v)}`);
          }
        }
      });
    }
  });

  // The keys each M5a procedure returns (apps/api/src on the m5a branch), so a fixture cannot drift from the code.
  test("fixture keys match the M5a responses", () => {
    const keys = (o: object) => Object.keys(o).sort();
    const MARKET = [
      "address",
      "token",
      "tokenIsView",
      "stockToken",
      "ticker",
      "date",
      "dayId",
      "slot",
      "kind",
      "outcomes",
      "edges8",
      "edgesShareEquivalent8",
      "shareEquivalentNote",
      "bWad",
      "budget",
      "multiplierSnapshot",
      "priorWad",
      "baseFeeBps",
      "rampMaxBps",
      "state",
      "winner",
      "voidReason",
      "voidPricesWad",
      "settlePrice8",
      "createdTs",
      "openTs",
      "haltTs",
      "closeTs",
      "lastPricesWad",
      "volume",
      "trades",
      "rule",
      "tieBand",
    ].sort();
    for (const m of typed.markets.data) expect(keys(m)).toEqual(MARKET);
    expect(keys(typed.market.data)).toEqual([...MARKET, "live"].sort());
    expect(keys(typed.market.data.live)).toEqual(["block", "pricesWad", "state"]);
    expect(keys(typed.markets.data[0]?.rule ?? {})).toEqual([
      "halt",
      "outcome",
      "settlement",
      "text",
      "void",
    ]);
    expect(keys(typed.markets.data[0]?.tieBand ?? {})).toEqual(["bps", "zones8", "zonesShare8"]);
    expect(Array.isArray(typed.quoteBuy.data.priceAfterWad)).toBe(true);
    expect(keys(typed.history.data)).toEqual([
      "from",
      "interval",
      "outcomes",
      "points",
      "to",
      "truncated",
    ]);
    expect(keys(typed.trades.data[0] ?? {})).toContain("side");
    expect(keys(typed.build.data)).toEqual(
      [
        "intentId",
        "mode",
        "intent",
        "quote",
        "typedData",
        "witnessTypeString",
        "direct",
        "approve",
        "fundsChecked",
        "gasSource",
      ].sort(),
    );
    expect(typeof typed.build.data.intent.deadline).toBe("string");
    expect(keys(typed.positions.data)).toEqual(["account", "claimable", "deferred", "positions"]);
    expect(keys(typed.account.data)).toEqual(
      [
        "account",
        "positions",
        "claimable",
        "pnl",
        "staking",
        "lp",
        "queuedRequests",
        "relaysToday",
      ].sort(),
    );
    expect(keys(typed.account.data.lp)).toEqual(
      [
        "balance",
        "deposited",
        "owedWithdrawal",
        "queuedValue",
        "result",
        "transferred",
        "valueAtNavDeposit",
        "valueAtNavInstant",
        "withdrawn",
      ].sort(),
    );
    expect(keys(typed.pool.data)).toEqual(
      [
        "block",
        "freeCash",
        "reserved",
        "navInstant",
        "navDeposit",
        "totalSupply",
        "navPerShareInstant",
        "navPerShareDeposit",
        "limits",
        "queue",
        "changes",
        "poolReturn",
        "dayLoss",
        "funding",
        "timelock",
        "deposits",
        "sharePrice",
        "disclosure",
      ].sort(),
    );
    expect(keys(typed.builder.data)).toEqual(["accruals", "builder", "call", "claimable"]);
    expect(keys(typed.status.data)).toEqual(
      ["alerts", "builds", "geofence", "health", "indexer", "relay", "settlement", "usdg"].sort(),
    );
    expect(keys(typed.status.data.alerts)).toEqual(["open", "resolved7d"]);
    expect(keys(typed.stats.data)).toEqual(
      [
        "activeMarketsByDay",
        "from",
        "phase",
        "safety",
        "thresholds",
        "thresholdsNote",
        "value",
      ].sort(),
    );
    expect(keys(typed.geoOpen.data)).toEqual(
      ["blocked", "country", "mode", "note", "open", "reason", "region", "scope"].sort(),
    );
  });

  test("addresses are checksummed", () => {
    for (const [name, f] of Object.entries(typed)) {
      walk(f, "", (k, v) => {
        if (ADDRESS_KEYS.has(k) && typeof v === "string") {
          if (!isAddress(v, { strict: true }) || getAddress(v) !== v) {
            throw new Error(`${name}.${k} is not a checksummed address: ${v}`);
          }
        }
      });
    }
  });
});
