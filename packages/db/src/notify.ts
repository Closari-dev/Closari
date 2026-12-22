// NOTIFY payloads: exactly the stream's server messages (spec §8.5), sent inside the indexer's transaction.
export const CHANNEL = "closari";

export type TradeMsg = {
  type: "trade";
  market: string;
  block: number;
  ts: number;
  tx: string;
  logIndex: number;
  owner: string;
  outcome: number;
  isBuy: boolean;
  shares: string;
  gross: string;
  fee: string;
  builder: string | null;
  pricesWad: string[];
};
export type PricesMsg = {
  type: "prices";
  market: string;
  block: number;
  ts: number;
  pricesWad: string[];
};
export type MarketMsg = {
  type: "market";
  market: string;
  block: number;
  state: "TRADING" | "RESOLVED" | "VOIDED";
  winner: number | null;
  voidReason: string | null;
  voidPricesWad: string[];
};
export type SettlementMsg = {
  type: "settlement";
  token: string;
  ticker: string;
  dayId: number;
  final: boolean;
  dayVoid: string;
  /** The close price; null (never "0") for a day that expired without one. */
  price8: string | null;
  /** The close round (CloseSettled.roundId); null for a day that expired without one. */
  roundId: string | null;
  block: number;
};
export type PoolMsg = {
  type: "pool";
  block: number;
  freeCash: string;
  reserved: string;
  navInstant: string;
  navDeposit: string;
  totalSupply: string;
};
export type ReorgMsg = { type: "reorg"; fromBlock: number };
export type StreamMessage = TradeMsg | PricesMsg | MarketMsg | SettlementMsg | PoolMsg | ReorgMsg;

/** Postgres caps a NOTIFY payload at 8,000 bytes; the largest message (a trade on 8 outcomes) is about 900. */
export function encodeNotify(m: StreamMessage): string {
  const s = JSON.stringify(m);
  if (Buffer.byteLength(s) > 7_900)
    throw new RangeError(`notify payload of ${Buffer.byteLength(s)} bytes (limit 7900)`);
  return s;
}
