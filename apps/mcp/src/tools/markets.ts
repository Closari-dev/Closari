import { z } from "zod";
import type { Market, MarketDetail, Quote } from "../api/types.ts";
import { FIELD, plural, STOCK_ADDRESSES, WAITING } from "../copy.ts";
import { chance, fromBase, isoTime, toBase, usdg } from "../units.ts";
import { defineTool, nowOf, READ, zAddress, zAmount, zDate, zOutcome, zSide } from "./define.ts";

/** A trade is possible now. The state alone does not say so: TRADING lasts from the listing until the result. */
export const openForTrading = (m: { state: string; haltTs: number }, now: number): boolean =>
  m.state === "TRADING" && now < m.haltTs;

function stateText(m: MarketDetail, now: number): string {
  const halt = isoTime(m.haltTs);
  const { state } = m.live;
  if (openForTrading({ state, haltTs: m.haltTs }, now))
    return `${state}, open for trading until ${halt}`;
  if (state === "TRADING") return WAITING.market(halt, isoTime(m.closeTs));
  return now < m.haltTs ? state : `${state}; trading ended at ${halt}`;
}

export const marketDisplay = (m: Market, now: number) => ({
  address: m.address,
  ticker: m.ticker,
  ...(m.tokenIsView ? { stock: STOCK_ADDRESSES(m.stockToken ?? "", m.token) } : {}),
  kind: m.kind,
  state: m.state,
  openForTrading: openForTrading(m, now),
  impliedChance: m.lastPricesWad.map((p) => chance(p)),
  haltTime: isoTime(m.haltTs),
  closeTime: isoTime(m.closeTs),
});

export const quoteDisplay = (q: Quote) => ({
  shares: fromBase(q.shares),
  gross: usdg(q.gross),
  fee: usdg(q.fee),
  total: usdg(q.total),
  averagePrice: chance(q.avgPriceWad),
  impliedChanceBefore: q.pricesWad.map((p) => chance(p)),
  impliedChanceAfter: q.priceAfterWad.map((p) => chance(p)),
  haltTime: isoTime(q.haltTs),
  feeRampActive: q.rampActive,
});

export const quoteSummary = (q: Quote) =>
  q.side === "buy"
    ? `Quote at block ${q.block}: buying ${fromBase(q.shares)} shares of outcome ${q.outcome} costs ${usdg(q.total)} including a ${usdg(q.fee)} fee.`
    : `Quote at block ${q.block}: selling ${fromBase(q.shares)} shares of outcome ${q.outcome} pays ${usdg(q.total)} after a ${usdg(q.fee)} fee.`;

export const getCalendar = defineTool({
  name: "closari_get_calendar",
  input: z.object({ from: zDate(FIELD.from), to: zDate(FIELD.to) }),
  annotations: READ,
  async run({ api }, i) {
    const r = await api.calendar({ from: i.from, to: i.to });
    const n = Array.isArray(r.data) ? r.data.length : 0;
    return { summary: `${n} calendar days from ${i.from} to ${i.to}.`, data: r.data, meta: r.meta };
  },
});

export const listMarkets = defineTool({
  name: "closari_list_markets",
  input: z.object({
    date: zDate(FIELD.date).optional(),
    ticker: z
      .string()
      .regex(/^[A-Za-z0-9.]{1,12}$/)
      .optional()
      .describe(FIELD.ticker),
    kind: z.enum(["ABOVE", "RANGE"]).optional().describe(FIELD.kind),
    state: z.enum(["TRADING", "RESOLVED", "VOIDED"]).optional().describe(FIELD.state),
    limit: z.number().int().min(1).max(100).default(20).describe(FIELD.limit),
    cursor: z.string().max(400).optional().describe(FIELD.cursor),
  }),
  annotations: READ,
  async run(deps, i) {
    const r = await deps.api.markets({ ...i, ticker: i.ticker?.toUpperCase() });
    const markets = r.data.map((m) => marketDisplay(m, nowOf(deps)));
    const open = markets.filter((m) => m.openForTrading).length;
    return {
      summary: `${plural(markets.length, "market", "markets")}, ${open} open for trading${r.nextCursor ? "; more with nextCursor" : ""}.`,
      data: r.data,
      meta: r.meta,
      display: { markets },
      extra: { nextCursor: r.nextCursor },
    };
  },
});

export const getMarket = defineTool({
  name: "closari_get_market",
  input: z.object({ address: zAddress(FIELD.address) }),
  annotations: READ,
  async run(deps, i) {
    const r = await deps.api.market(i.address);
    const m = r.data;
    const now = nowOf(deps);
    return {
      summary: `${m.ticker} ${m.kind} market for ${m.date}, ${stateText(m, now)}.`,
      data: m,
      meta: r.meta,
      display: {
        ...marketDisplay({ ...m, state: m.live.state }, now),
        impliedChance: m.live.pricesWad.map((p) => chance(p)),
        liveBlock: m.live.block,
      },
    };
  },
});

export const quote = defineTool({
  name: "closari_quote",
  input: z.object({
    address: zAddress(FIELD.address),
    outcome: zOutcome,
    shares: zAmount(FIELD.shares),
    side: zSide,
    account: zAddress(FIELD.account).optional(),
  }),
  annotations: READ,
  async run({ api }, i) {
    const shares = toBase("shares", i.shares, { positive: true });
    const r = await api.quote(i.address, {
      outcome: i.outcome,
      shares,
      side: i.side,
      account: i.account,
    });
    return {
      summary: quoteSummary(r.data),
      data: r.data,
      meta: r.meta,
      display: quoteDisplay(r.data),
    };
  },
});

export const getHistory = defineTool({
  name: "closari_get_history",
  input: z.object({
    address: zAddress(FIELD.address),
    interval: z
      .enum(["trade", "1m", "5m", "15m", "1h", "1d"])
      .default("1h")
      .describe(FIELD.interval),
    from: z.number().int().min(0).optional().describe(FIELD.fromTs),
    to: z.number().int().min(0).optional().describe(FIELD.toTs),
  }),
  annotations: READ,
  async run({ api }, i) {
    const r = await api.history(i.address, { interval: i.interval, from: i.from, to: i.to });
    return {
      summary: `Price history for ${i.address} at ${i.interval}.`,
      data: r.data,
      meta: r.meta,
    };
  },
});
