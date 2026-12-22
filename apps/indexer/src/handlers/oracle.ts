import { settlement } from "@closari/core";
import { schema } from "@closari/db";
import { and, desc, eq } from "drizzle-orm";
import type { Handler } from "./index.ts";
import { argsOf, base, key, tsOrNull } from "./util.ts";

/** Chainlink settlement spec §10.1: settleClose emits CloseSettled then DayFinal; voidExpired emits DayFinal alone. */
export const ORACLE_HANDLERS: Record<string, Handler> = {
  "oracle.CloseSettled": {
    async prefetch(ev, pc) {
      await pc.reader.tx(ev.tx);
    },
    async apply(ev, pc, tx) {
      const a = argsOf(ev);
      const token = a.addr("token");
      const dayId = a.num("dayId");
      await tx
        .insert(schema.closeSettlements)
        .values({
          ...base(ev, pc),
          token,
          dayId,
          roundId: a.big("roundId"),
          answer: a.big("answer"),
          updatedAt: tsOrNull(a.big("updatedAt")),
          latestRoundId: a.big("latestRoundId"),
          dayVoid: a.num("dayVoid"),
          sender: (await pc.reader.tx(ev.tx)).from,
        })
        .onConflictDoNothing();
      pc.touched.settlements.add(key(token, dayId));
    },
  },
  "oracle.DayFinal": {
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
          kind: 0,
          price8: a.big("price8"),
          dayVoid: a.num("dayVoid"),
        })
        .onConflictDoNothing();
      pc.touched.settlements.add(key(token, dayId));
      const c = schema.closeSettlements;
      const [settled] = await tx
        .select({ roundId: c.roundId })
        .from(c)
        .where(and(eq(c.token, token), eq(c.dayId, dayId), eq(c.tx, ev.tx)))
        .orderBy(desc(c.logIndex))
        .limit(1);
      pc.notes.push({
        type: "settlement",
        token,
        ticker: pc.ix.tickers.get(token) ?? token,
        dayId,
        final: true,
        dayVoid: settlement.voidReasonName(a.num("dayVoid")),
        // Without a CloseSettled the day expired: no price and no round, as in the settlements table.
        price8: settled ? a.big("price8").toString() : null,
        roundId: settled ? settled.roundId.toString() : null,
        block: ev.block,
      });
    },
  },
};
