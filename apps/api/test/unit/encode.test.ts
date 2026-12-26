import { describe, expect, test } from "bun:test";
import { settlement } from "@closari/core";
import { haltRule, outcomeRule, SETTLEMENT_RULE, VOID_RULE } from "../../src/copy/rules.ts";
import { encodeMarket, type MarketRow, marketKind, tieBandOf } from "../../src/procs/encode.ts";
import { encodePosition, type PosRow } from "../../src/procs/positions.ts";

const row = (o: Partial<MarketRow> = {}): MarketRow => ({
  address: Buffer.alloc(20, 0xa0),
  token: Buffer.alloc(20, 0x70),
  stock_token: null,
  ticker: "NVDA",
  day_id: 20782,
  slot: 6,
  kind: 1,
  n: 3,
  edges_price8: ["18550000000", "19100000000"],
  b_wad: "1000000000000000000000",
  budget: "2000000000",
  multiplier: "1000000000000000000",
  prior_wad: ["333333333333333334", "333333333333333333", "333333333333333333"],
  base_fee_bps: 50,
  ramp_max_bps: 250,
  state: 0,
  winner: null,
  void_reason: null,
  void_prices_wad: null,
  settle_price8: null,
  open_ts: "2026-11-25T14:30:00.000Z",
  halt_ts: "2026-11-25T14:30:00.000Z",
  close_ts: "2026-11-25T21:00:00.000Z",
  created_ts: "2026-11-25T12:00:00.000Z",
  tie_band_bps: 50,
  last_prices: null,
  volume: "0",
  trades: "0",
  ...o,
});

describe("market encoding (Chainlink settlement spec §11.7, §11.9)", () => {
  test("the tie band: each edge's zone in token terms and its share-price equivalent", () => {
    const m = encodeMarket(row());
    const zones = ["18550000000", "19100000000"].map(
      (e) => settlement.tieZoneBounds(BigInt(e), 50).map(String) as [string, string],
    );
    expect(m.tieBand).toEqual({ bps: 50, zones8: zones, zonesShare8: zones });
    const doubled = tieBandOf(["19100000000"], 50, "2000000000000000000");
    const [lo, hi] = settlement.tieZoneBounds(19_100_000_000n, 50);
    expect(doubled?.zonesShare8).toEqual([[(lo / 2n).toString(), (hi / 2n).toString()]]);
    expect(encodeMarket(row({ tie_band_bps: null })).tieBand).toBeNull();
  });

  test("the rule: core's sentences, the C24 wording, never Pyth or 'official close'", () => {
    const m = encodeMarket(row());
    expect(m.rule.settlement).toBe(settlement.SETTLEMENT_RULE);
    expect(m.rule.void).toBe(settlement.VOID_RULE);
    expect(SETTLEMENT_RULE).toContain(
      "the Chainlink price at the bell, usually within 0.5% of that print",
    );
    // Every void rule stands next to the price (settlement spec C24): the tie band, the guards, the expiry.
    for (const part of [
      "within 0.5% of the settlement price",
      "a split, dividend or other corporate action touches the stock token",
      "its price feed is paused",
      "more than about a day old",
      "more than double or less than half the day's reference price",
      "no usable round is recorded within two hours of the bell",
    ])
      expect(VOID_RULE).toContain(part);
    for (const s of [SETTLEMENT_RULE, VOID_RULE, m.rule.outcome, m.rule.halt]) {
      expect(s.toLowerCase()).not.toContain("pyth");
      expect(s.toLowerCase()).not.toContain("official close");
    }
    // Between the halt and the result a market stands still for hours: the rule names both moments.
    expect(m.rule.halt).toBe(
      "Trading ends at 2026-11-25T14:30:00.000Z, when the US market opens on that day. The result follows after the close at 2026-11-25T21:00:00.000Z.",
    );
    expect(m.rule.halt).toBe(haltRule(m.haltTs, m.closeTs));
    // §11.7: the whole §11.9 text, core's constant, next to the parts.
    expect(m.rule.text).toBe(settlement.CLOSE_RULE_TEXT);
    expect(m.rule.text).toContain(settlement.HALT_RULE);
  });

  test("kind is ABOVE or RANGE; the reserved UPDOWN value is a clear error, never shown", () => {
    expect([encodeMarket(row({ kind: 0 })).kind, encodeMarket(row()).kind]).toEqual([
      "ABOVE",
      "RANGE",
    ]);
    expect(() => encodeMarket(row({ kind: 2 }))).toThrow(/kind 2 \(UPDOWN\), a reserved format/);
    expect(() => marketKind(2, "0xabc")).toThrow("market 0xabc");
  });

  test("outcome rules for ABOVE and RANGE", () => {
    expect(outcomeRule("ABOVE", "NVDA", "2026-11-25", ["19100000000"])).toBe(
      "Outcome 1 if the NVDA settlement price for 2026-11-25 is above 191.00, else outcome 0.",
    );
    expect(outcomeRule("RANGE", "NVDA", "2026-11-25", ["18550000000", "19100000000"])).toBe(
      "The winning outcome is the number of edges (185.50, 191.00) below the NVDA settlement price for 2026-11-25.",
    );
    expect(
      encodeMarket(row({ kind: 0, n: 2, edges_price8: ["19100000000"] })).rule.outcome,
    ).toContain("above 191.00");
  });
});

describe("position encoding", () => {
  const row = (kind: number): PosRow => ({
    market: Buffer.from("00000000000000000000000000000000000000a1", "hex"),
    ticker: "NVDA",
    day_id: 20782,
    kind,
    state: 0,
    winner: null,
    void_reason: null,
    halt_ts: "2026-11-25 14:30:00+00",
    outcome: 1,
    shares: "1000000",
    fees_paid: "0",
    net_paid: "0",
    last_prices: null,
    prior_wad: [],
  });
  test("kind is ABOVE or RANGE, as on markets; the reserved kind 2 is an error, never UPDOWN", () => {
    expect(encodePosition(row(0)).kind).toBe("ABOVE");
    expect(encodePosition(row(1)).kind).toBe("RANGE");
    expect(() => encodePosition(row(2))).toThrow("reserved format");
  });
});

test("a strike of a stock with steps of ten cents is written to the cent", () => {
  const rule = (e: string) => outcomeRule("ABOVE", "INTC", "2026-12-30", [e]);
  expect(rule("3710000000")).toContain("is above 37.10, else");
  expect(rule("16030000000")).toContain("is above 160.30, else");
  expect(rule("3700000000")).toContain("is above 37.00, else");
  expect(outcomeRule("RANGE", "INTC", "2026-12-30", ["3690000000", "3730000000"])).toContain(
    "(36.90, 37.30)",
  );
});
