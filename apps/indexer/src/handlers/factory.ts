import { settlement } from "@closari/core";
import { schema } from "@closari/db";
import { and, asc, eq } from "drizzle-orm";
import type { Handler } from "./index.ts";
import { argsOf, base, strs, ZERO } from "./util.ts";

export const FACTORY_HANDLERS: Record<string, Handler> = {
  "factory.MarketSkipped": {
    async apply(ev, pc, tx) {
      const a = argsOf(ev);
      const reason = a.num("reason");
      await tx
        .insert(schema.marketSkips)
        .values({
          ...base(ev, pc),
          token: a.addr("token"),
          dayId: a.num("dayId"),
          slot: a.num("index"),
          reason,
          label: settlement.SKIP_REASONS[reason] ?? `REASON_${reason}`,
        })
        .onConflictDoNothing();
    },
  },
  "factory.DayListed": {
    async prefetch(ev, pc) {
      const a = argsOf(ev);
      const block = BigInt(ev.block);
      await pc.reader.dayInfo(a.addr("token"), a.num("dayId"), block);
      for (const m of a.addrs("markets")) {
        if (m === ZERO) continue;
        const k = await pc.reader.marketConfig(m, block);
        pc.ix.known.markets.set(m, { token: k.token, dayId: k.dayId, haltTs: k.haltTs, n: k.n });
      }
    },
    async apply(ev, pc, tx) {
      const a = argsOf(ev);
      const token = a.addr("token");
      const dayId = a.num("dayId");
      const block = BigInt(ev.block);
      const d = await pc.reader.dayInfo(token, dayId, block);
      const skips = await tx
        .select({
          slot: schema.marketSkips.slot,
          reason: schema.marketSkips.reason,
          label: schema.marketSkips.label,
        })
        .from(schema.marketSkips)
        .where(and(eq(schema.marketSkips.token, token), eq(schema.marketSkips.dayId, dayId)))
        .orderBy(asc(schema.marketSkips.slot));
      const markets = a.addrs("markets");
      await tx
        .insert(schema.listings)
        .values({
          ...base(ev, pc),
          token,
          dayId,
          refPrice8: a.big("refPrice8"),
          multiplier: a.big("multiplier"),
          tieBandBps: d.tieBandBps,
          refRoundId: a.big("refRoundId"),
          clFeed: d.clFeed,
          createdTs: d.createdTs === null ? null : new Date(d.createdTs * 1_000),
          openTs: d.openTs === null ? null : new Date(d.openTs * 1_000),
          closeTs: d.closeTs === null ? null : new Date(d.closeTs * 1_000),
          readsUnavailable: !d.available,
          markets,
          skipped: skips,
        })
        .onConflictDoNothing();
      if (!d.available)
        pc.findings.push({
          code: "readUnavailable",
          key: `readUnavailable:dayInfo:${ev.tx}:${ev.logIndex}`,
          severity: "warn",
          msg: "dayInfo returned no data for a listed day: the listing is stored flagged, without the factory's fields",
          detail: { token, dayId, block: ev.block },
        });
      for (const [slot, m] of markets.entries()) {
        if (m === ZERO) continue;
        const k = await pc.reader.marketConfig(m, block);
        await tx
          .insert(schema.markets)
          .values({
            address: m,
            ...base(ev, pc),
            token,
            dayId,
            slot,
            kind: k.kind,
            n: k.n,
            edgesPrice8: strs(k.edges),
            bWad: k.bWad,
            budget: k.budget,
            multiplier: k.multiplierSnapshot,
            priorWad: strs(k.priorWad),
            baseFeeBps: k.baseFeeBps,
            rampMaxBps: k.rampMaxBps,
            createdTs: new Date(k.createdTs * 1_000),
            openTs: new Date(k.openTs * 1_000),
            haltTs: new Date(k.haltTs * 1_000),
            closeTs: new Date(k.closeTs * 1_000),
          })
          .onConflictDoNothing();
        pc.touched.markets.add(m);
      }
      pc.touched.days.add(dayId);
      if (!pc.ix.tickers.has(token))
        pc.findings.push({
          code: "startBlockAfterAssets",
          key: `startBlockAfterAssets:${token}`,
          severity: "critical",
          msg: "a listed token was never seen in AssetSet: START_BLOCK is after the asset setup",
          detail: { token, dayId },
        });
    },
  },
};
