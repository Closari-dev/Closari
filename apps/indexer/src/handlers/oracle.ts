import { settlement } from "@closari/core";
import { schema, type Tx } from "@closari/db";
import { and, eq, max } from "drizzle-orm";
import type { Address } from "viem";
import type { PageCtx } from "../context.ts";
import type { Decoded } from "../decode.ts";
import type { Handler } from "./index.ts";
import { argsOf, base, key } from "./util.ts";

const note = (
  pc: PageCtx,
  ev: Decoded,
  token: Address,
  dayId: number,
  kind: 0 | 1,
  tier: number,
  final: boolean,
  dayVoid: number,
  price8: bigint,
) =>
  pc.notes.push({
    type: "settlement",
    token,
    ticker: pc.ix.tickers.get(token) ?? token,
    dayId,
    kind: kind === 0 ? "close" : "open",
    tier: settlement.tierName(tier),
    final,
    dayVoid: settlement.voidReasonName(dayVoid),
    price8: price8.toString(),
    block: ev.block,
  });

const submission = (kind: 0 | 1): Handler => ({
  async prefetch(ev, pc) {
    await pc.reader.tx(ev.tx);
  },
  async apply(ev, pc, tx) {
    const a = argsOf(ev);
    const token = a.addr("token");
    const dayId = a.num("dayId");
    const sender = (await pc.reader.tx(ev.tx)).from;
    await tx
      .insert(schema.settlementSubmissions)
      .values({
        ...base(ev, pc),
        token,
        dayId,
        kind,
        tier: a.num("tier"),
        price8: a.big("price8"),
        conf8: a.big("conf8"),
        publishTime: kind === 0 ? new Date(a.num("publishTime") * 1_000) : null,
        sender,
      })
      .onConflictDoNothing();
    pc.touched.settlements.add(key(token, dayId, kind));
    note(pc, ev, token, dayId, kind, a.num("tier"), false, 0, a.big("price8"));
  },
});

async function maxTier(tx: Tx, token: Address, dayId: number, kind: 0 | 1): Promise<number> {
  const s = schema.settlementSubmissions;
  const [r] = await tx
    .select({ t: max(s.tier) })
    .from(s)
    .where(and(eq(s.token, token), eq(s.dayId, dayId), eq(s.kind, kind)));
  return Number(r?.t ?? 0);
}

const finalEvent = (kind: 0 | 1): Handler => ({
  async apply(ev, pc, tx) {
    const a = argsOf(ev);
    const token = a.addr("token");
    const dayId = a.num("dayId");
    await tx
      .insert(schema.settlementFinals)
      .values({
        ...base(ev, pc),
        token,
        dayId,
        kind,
        price8: a.big("price8"),
        dayVoid: a.num("dayVoid"),
      })
      .onConflictDoNothing();
    pc.touched.settlements.add(key(token, dayId, kind));
    note(
      pc,
      ev,
      token,
      dayId,
      kind,
      await maxTier(tx, token, dayId, kind),
      true,
      a.num("dayVoid"),
      a.big("price8"),
    );
  },
});

export const ORACLE_HANDLERS: Record<string, Handler> = {
  "oracle.CloseSubmitted": submission(0),
  "oracle.OpenRecorded": submission(1),
  "oracle.DayFinal": finalEvent(0),
  "oracle.OpenFinal": finalEvent(1),
  "oracle.CrossCheck": {
    async apply(ev, pc, tx) {
      const a = argsOf(ev);
      const token = a.addr("token");
      const dayId = a.num("dayId");
      const updatedAt = a.num("updatedAt");
      await tx
        .insert(schema.crossChecks)
        .values({
          ...base(ev, pc),
          token,
          dayId,
          roundId: a.big("roundId"),
          answer: a.big("clAnswer"),
          updatedAt: updatedAt === 0 ? null : new Date(updatedAt * 1_000),
          fresh: a.bool("fresh"),
          diffBps: a.num("diffBps"),
        })
        .onConflictDoNothing();
      pc.touched.settlements.add(key(token, dayId, 0));
    },
  },
};
