import { settlement } from "@closari/core";
import { toAddress } from "@closari/db";
import { z } from "zod";
import { decodeCursor, enc, encodeCursor } from "../envelope.ts";
import { ApiError } from "../errors.ts";
import { encodeMarket, MARKET_SELECT, type MarketRow } from "./encode.ts";
import { ok, page, proc } from "./registry.ts";
import {
  isBounded,
  MAX_DAY_ID,
  zAddress,
  zCursor,
  zDay,
  zKind,
  zLimit,
  zState,
} from "./schemas.ts";

const b = (a: string) => Buffer.from(a.slice(2), "hex");
const KIND = { ABOVE: 0, RANGE: 1, UPDOWN: 2 } as const;
const STATE = { TRADING: 0, RESOLVED: 1, VOIDED: 2 } as const;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

export const marketsList = proc({
  name: "markets.list",
  kind: "query",
  method: "GET",
  path: "/markets",
  cls: "read",
  description:
    "Markets with edges, latest prices, volume, state, halt time and the settlement rule",
  input: z.object({
    date: zDay.optional(),
    ticker: z.string().max(12).optional().describe("Stock ticker"),
    kind: zKind.optional(),
    state: zState.optional(),
    limit: zLimit,
    cursor: zCursor,
  }),
  async run(ctx, i) {
    const sql = ctx.deps.sql;
    const cur = i.cursor
      ? decodeCursor<{ d: number; a: string }>(
          i.cursor,
          (v) =>
            isObj(v) &&
            isBounded(v.d, MAX_DAY_ID) &&
            typeof v.a === "string" &&
            /^0x[0-9a-fA-F]{40}$/.test(v.a),
        )
      : null;
    const rows = await sql<MarketRow[]>`
      select ${sql.unsafe(MARKET_SELECT)} from markets m left join assets a on a.token = m.token
      where true
      ${i.date !== undefined ? sql`and m.day_id = ${i.date}` : sql``}
      ${i.ticker ? sql`and upper(a.ticker) = ${i.ticker.toUpperCase()}` : sql``}
      ${i.kind ? sql`and m.kind = ${KIND[i.kind]}` : sql``}
      ${i.state ? sql`and m.state = ${STATE[i.state]}` : sql``}
      ${cur ? sql`and (m.day_id < ${cur.d} or (m.day_id = ${cur.d} and m.address > ${b(cur.a)}))` : sql``}
      order by m.day_id desc, m.address asc limit ${i.limit + 1}`;
    const more = rows.length > i.limit;
    const data = rows.slice(0, i.limit).map(encodeMarket);
    const last = data.at(-1);
    return page(ctx, data, more && last ? encodeCursor({ d: last.dayId, a: last.address }) : null);
  },
});

export const marketsGet = proc({
  name: "markets.get",
  kind: "query",
  method: "GET",
  path: "/markets/:address",
  cls: "read",
  description:
    "One market: full config, live prices and state at the head, final information and the rule in plain words",
  input: z.object({ address: zAddress }),
  async run(ctx, { address }) {
    const sql = ctx.deps.sql;
    const [r] = await sql<MarketRow[]>`
      select ${sql.unsafe(MARKET_SELECT)} from markets m left join assets a on a.token = m.token
      where m.address = ${b(address)}`;
    if (!r) throw new ApiError("NOT_FOUND", { market: address });
    const live = await ctx.deps.chain.marketLive(address);
    return ok(ctx, {
      ...encodeMarket(r),
      live: {
        block: Number(live.block),
        state: settlement.stateName(live.state),
        pricesWad: enc.bigs(live.pricesWad),
      },
    });
  },
});

export const marketsTrades = proc({
  name: "markets.trades",
  kind: "query",
  method: "GET",
  path: "/markets/:address/trades",
  cls: "read",
  description: "Trades on one market, newest at the top",
  input: z.object({ address: zAddress, limit: zLimit, cursor: zCursor }),
  async run(ctx, { address, limit, cursor }) {
    const sql = ctx.deps.sql;
    const c = cursor
      ? decodeCursor<{ b: number; l: number }>(
          cursor,
          (v) =>
            isObj(v) && isBounded(v.b, Number.MAX_SAFE_INTEGER) && isBounded(v.l, 2_147_483_647),
        )
      : null;
    const rows = await sql<
      {
        ts: string;
        block: string;
        tx: Buffer;
        log_index: number;
        owner: Buffer;
        outcome: number;
        is_buy: boolean;
        shares: string;
        gross: string;
        fee: string;
        builder: Buffer | null;
        prices_wad: string[];
      }[]
    >`
      select ts, block::text, tx, log_index, owner, outcome, is_buy, shares::text, gross::text, fee::text, builder, prices_wad
      from trades where market = ${b(address)}
      ${c ? sql`and (block < ${c.b} or (block = ${c.b} and log_index < ${c.l}))` : sql``}
      order by block desc, log_index desc limit ${limit + 1}`;
    const more = rows.length > limit;
    const data = rows.slice(0, limit).map((t) => ({
      block: Number(t.block),
      ts: enc.ts(t.ts),
      tx: `0x${t.tx.toString("hex")}`,
      logIndex: t.log_index,
      owner: toAddress(t.owner),
      outcome: t.outcome,
      side: t.is_buy ? "BUY" : "SELL",
      shares: t.shares,
      gross: t.gross,
      fee: t.fee,
      builder: t.builder ? toAddress(t.builder) : null,
      pricesWad: t.prices_wad,
    }));
    const last = data.at(-1);
    return page(ctx, data, more && last ? encodeCursor({ b: last.block, l: last.logIndex }) : null);
  },
});
