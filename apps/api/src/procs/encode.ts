import { calendar, settlement, units } from "@closari/core";
import { toAddress } from "@closari/db";
import { haltRule, outcomeRule, SETTLEMENT_RULE, VOID_RULE } from "../copy/rules.ts";
import { enc } from "../envelope.ts";

/** Timestamps are strings here: raw `sql` returns them unparsed (see @closari/db). */
export type MarketRow = {
  address: Buffer;
  token: Buffer;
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
  last_prices: string[] | null;
  volume: string;
  trades: string;
};

export const MARKET_SELECT = `
  m.address, m.token, a.ticker, m.day_id, m.slot, m.kind, m.n, m.edges_price8, m.b_wad::text, m.budget::text, m.multiplier::text,
  m.prior_wad, m.base_fee_bps, m.ramp_max_bps, m.state, m.winner, m.void_reason, m.void_prices_wad, m.settle_price8::text,
  m.open_ts, m.halt_ts, m.close_ts, m.created_ts,
  (select t.prices_wad from trades t where t.market = m.address order by t.block desc, t.log_index desc limit 1) as last_prices,
  (select coalesce(sum(t.gross), 0)::text from trades t where t.market = m.address) as volume,
  (select count(*)::text from trades t where t.market = m.address) as trades`;

/** A market as every endpoint shows it (spec §8.1: haltTs, the rule, share-price equivalents labelled display only). */
export function encodeMarket(r: MarketRow) {
  const kind = settlement.kindName(r.kind);
  const ticker = r.ticker ?? toAddress(r.token);
  const date = calendar.isoOf(r.day_id);
  const haltTs = enc.ts(r.halt_ts) as number;
  return {
    address: toAddress(r.address),
    token: toAddress(r.token),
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
    closeTs: enc.ts(r.close_ts),
    lastPricesWad: r.last_prices ?? r.prior_wad,
    volume: r.volume,
    trades: Number(r.trades),
    rule: {
      settlement: SETTLEMENT_RULE,
      outcome: outcomeRule(kind, ticker, date, r.edges_price8),
      halt: haltRule(haltTs),
      void: VOID_RULE,
    },
  };
}
