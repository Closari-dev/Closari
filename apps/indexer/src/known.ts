import { type Db, schema } from "@closari/db";
import type { IndexerCtx } from "./context.ts";
import type { Known } from "./decode.ts";

export async function loadKnown(db: Db, core: Known["core"]): Promise<Known> {
  const rows = await db
    .select({
      a: schema.markets.address,
      token: schema.markets.token,
      dayId: schema.markets.dayId,
      haltTs: schema.markets.haltTs,
      n: schema.markets.n,
    })
    .from(schema.markets);
  return {
    core,
    markets: new Map(
      rows.map((r) => [
        r.a,
        {
          token: r.token,
          dayId: r.dayId,
          haltTs: Math.floor(r.haltTs.getTime() / 1_000),
          n: r.n,
        },
      ]),
    ),
  };
}

/** Rebuilds the in-memory market set and ticker book from the database, in place (the decoder and the pager hold
 *  `ix.known`). Run after a failed page, so nothing a rolled-back page learned lingers; Task 5's rewind calls it too. */
export async function reloadKnownState(ix: IndexerCtx): Promise<void> {
  const fresh = await loadKnown(ix.db, ix.known.core);
  ix.known.markets.clear();
  for (const [k, v] of fresh.markets) ix.known.markets.set(k, v);
  await ix.tickers.reload(ix.db);
}
