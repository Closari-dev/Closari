import { schema } from "@closari/db";
import { and, sql as dsql, eq, isNull, or } from "drizzle-orm";
import type { IndexerCtx, Job } from "../context.ts";
import { getCursor } from "../meta.ts";
import { refreshPositions } from "./refresh.ts";

/** D15: every 10 minutes the accounts touched since their last check are read with shares(account, i). */
export const positionCheckJob: Job = {
  name: "positions.check",
  everyMs: 600_000,
  async run(ix: IndexerCtx) {
    const c = await getCursor(ix.db);
    if (!c) return;
    const p = schema.positions;
    const due = await ix.db
      .select()
      .from(p)
      .where(or(isNull(p.checkedBlock), dsql`${p.lastBlock} > ${p.checkedBlock}`))
      .limit(500);
    for (const r of due) {
      const onchain = await ix.reader.shares(r.market, r.owner, r.outcome, c.block);
      const k = `positionMismatch:${r.market}:${r.owner}:${r.outcome}`;
      if (onchain !== r.shares) {
        await ix.alerts.raise(
          "positionMismatch",
          k,
          "warn",
          "indexed shares differ from shares() on chain",
          {
            market: r.market,
            owner: r.owner,
            outcome: r.outcome,
            indexed: r.shares,
            onchain,
          },
        );
        await ix.db.transaction((tx) => refreshPositions(tx, r.market, r.owner));
      } else await ix.alerts.clear(k);
      await ix.db
        .update(p)
        .set({ checkedBlock: Number(c.block) })
        .where(and(eq(p.market, r.market), eq(p.owner, r.owner), eq(p.outcome, r.outcome)));
    }
  },
};
