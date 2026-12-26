import { calendar, settlement, units } from "@closari/core";
import { toAddress } from "@closari/db";
import {
  CLOSE_RULE_TEXT,
  haltRule,
  outcomeRule,
  SETTLEMENT_RULE,
  VOID_RULE,
} from "../copy/rules.ts";
import { enc } from "../envelope.ts";

/** Timestamps are strings here: raw `sql` returns them unparsed (see @closari/db). */
export type MarketRow = {
  address: Buffer;
  token: Buffer;
  /** The stock token, when `token` is a view of it. */
  stock_token: Buffer | null;
  ticker: string | null;
  day_id: number;
  slot: number;
  kind: number;
  n: number;
  edges_price8: string[];
  b_wad: string;
  budget: string;
  multiplier: string;
  prior_wad: string[];
  base_fee_bps: number;
  ramp_max_bps: number;
  state: number;
  winner: number | null;
  void_reason: number | null;
  void_prices_wad: string[] | null;
  settle_price8: string | null;
  open_ts: string;
  halt_ts: string;
  close_ts: string;
  created_ts: string;
  tie_band_bps: number | null;
  last_prices: string[] | null;
  volume: string;
  trades: string;
};

export const MARKET_SELECT = `
  m.address, m.token, a.stock_token, a.ticker, m.day_id, m.slot, m.kind, m.n, m.edges_price8, m.b_wad::text, m.budget::text, m.multiplier::text,
  m.prior_wad, m.base_fee_bps, m.ramp_max_bps, m.state, m.winner, m.void_reason, m.void_prices_wad, m.settle_price8::text,
  m.open_ts, m.halt_ts, m.close_ts, m.created_ts,
  (select l.tie_band_bps from listings l where l.token = m.token and l.day_id = m.day_id) as tie_band_bps,
  (select t.prices_wad from trades t where t.market = m.address order by t.block desc, t.log_index desc limit 1) as last_prices,
  (select coalesce(sum(t.gross), 0)::text from trades t where t.market = m.address) as volume,
  (select count(*)::text from trades t where t.market = m.address) as trades`;

/** The day's tie band and each edge's tie zone (spec §6.2, §11.7): the settlement prices that would void the market,
 *  in token terms and as share-price equivalents (display only). Null when the listing's reads were unavailable. */
export function tieBandOf(edges8: readonly string[], bps: number | null, multiplier: string) {
  if (bps === null) return null;
  const zones8 = edges8.map(
    (e) => settlement.tieZoneBounds(BigInt(e), bps).map(String) as [string, string],
  );
  const share = (p: string) => units.shareEquivalent(BigInt(p), BigInt(multiplier)).toString();
  return {
    bps,
    zones8,
    zonesShare8: zones8.map(([lo, hi]) => [share(lo), share(hi)] as [string, string]),
  };
}

/** The market formats a listing can hold: ABOVE (0) and RANGE (1). Kind 2 (UPDOWN) stays in the contracts' enum as a
 *  reserved value that no contract lists (Chainlink settlement spec C11), so a row with it is a data error. */
export function marketKind(n: number, market: string): "ABOVE" | "RANGE" {
  const k = settlement.kindName(n);
  if (k === "ABOVE" || k === "RANGE") return k;
  throw new Error(`market ${market} has kind ${n} (${k}), a reserved format that is never listed`);
}

/** Both addresses of a stock, so that nobody takes the one for the other. `token`: what Closari's contracts call it; on Base a
 *  view, which only answers their questions. `stockToken`: what people hold and trade. */
export const stockAddresses = (token: Buffer, stockToken: Buffer | null | undefined) => ({
  token: toAddress(token),
  tokenIsView: Boolean(stockToken),
  stockToken: toAddress(stockToken ?? token),
});

/** A market as every endpoint shows it (spec §8.1: haltTs, the rule, share-price equivalents labelled display only). */
export function encodeMarket(r: MarketRow) {
  const kind = marketKind(r.kind, toAddress(r.address));
  const ticker = r.ticker ?? toAddress(r.token);
  const date = calendar.isoOf(r.day_id);
  const haltTs = enc.ts(r.halt_ts) as number;
  const closeTs = enc.ts(r.close_ts) as number;
  return {
    address: toAddress(r.address),
    ...stockAddresses(r.token, r.stock_token),
    ticker,
    date,
    dayId: r.day_id,
    slot: r.slot,
    kind,
    outcomes: r.n,
    edges8: r.edges_price8,
    edgesShareEquivalent8: r.edges_price8.map((e) =>
      units.shareEquivalent(BigInt(e), BigInt(r.multiplier)).toString(),
    ),
    shareEquivalentNote: units.DISPLAY_ONLY,
    tieBand: tieBandOf(r.edges_price8, r.tie_band_bps, r.multiplier),
    bWad: r.b_wad,
    budget: r.budget,
    multiplierSnapshot: r.multiplier,
    priorWad: r.prior_wad,
    baseFeeBps: r.base_fee_bps,
    rampMaxBps: r.ramp_max_bps,
    state: settlement.stateName(r.state),
    winner: r.winner,
    voidReason: r.void_reason === null ? null : settlement.voidReasonName(r.void_reason),
    voidPricesWad: r.void_prices_wad ?? [],
    settlePrice8: r.settle_price8,
    createdTs: enc.ts(r.created_ts),
    openTs: enc.ts(r.open_ts),
    haltTs,
    closeTs,
    lastPricesWad: r.last_prices ?? r.prior_wad,
    volume: r.volume,
    trades: Number(r.trades),
    rule: {
      /** The whole close rule of spec §11.9 in one string (core's CLOSE_RULE_TEXT); the parts follow. */
      text: CLOSE_RULE_TEXT,
      settlement: SETTLEMENT_RULE,
      outcome: outcomeRule(kind, ticker, date, r.edges_price8),
      halt: haltRule(haltTs, closeTs),
      void: VOID_RULE,
    },
  };
}
