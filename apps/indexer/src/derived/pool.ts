import { CHANNEL, encodeNotify, type PoolMsg, schema, type Tx } from "@closari/db";
import { sql as dsql } from "drizzle-orm";
import type { DeriveStep, IndexerCtx, Job } from "../context.ts";
import { tsOf } from "../context.ts";
import type { Decoded } from "../decode.ts";
import { getCursor } from "../meta.ts";
import type { PoolSnap } from "../reader.ts";

const poolBlocks = (events: Decoded[]) =>
  [
    ...new Set(
      events.filter((e) => e.contract === "pool" && e.name !== "LimitsSet").map((e) => e.block),
    ),
  ].sort((a, b) => a - b);

export function snapshotRow(
  ts: Date,
  block: number,
  trigger: "event" | "tick",
  s: PoolSnap | null,
) {
  return {
    ts,
    readBlock: block,
    trigger,
    missing: s === null,
    freeCash: s?.freeCash ?? null,
    reserved: s?.reserved ?? null,
    navInstant: s?.navInstant ?? null,
    navDeposit: s?.navDeposit ?? null,
    totalSupply: s?.totalSupply ?? null,
    queuedShares: s?.queuedShares ?? null,
    owedTotal: s?.owedTotal ?? null,
    sumWorst: s?.sumWorst ?? null,
    sumBest: s?.sumBest ?? null,
    tradedLive: s?.tradedLive ?? null,
  };
}

const poolMsg = (block: number, s: PoolSnap): PoolMsg => ({
  type: "pool",
  block,
  freeCash: s.freeCash.toString(),
  reserved: s.reserved.toString(),
  navInstant: s.navInstant.toString(),
  navDeposit: s.navDeposit.toString(),
  totalSupply: s.totalSupply.toString(),
});

async function insertSnapshot(tx: Tx, row: ReturnType<typeof snapshotRow>) {
  await tx.insert(schema.poolSnapshots).values(row).onConflictDoNothing();
}

/** D18: a snapshot (both NAVs and the ledger) at each block holding a pool event; missing state is flagged. */
export const poolStep: DeriveStep = {
  name: "pool",
  async prefetch(pc, events) {
    for (const b of poolBlocks(events)) await pc.reader.poolSnapshot(BigInt(b));
  },
  async apply(tx, pc, events) {
    for (const b of poolBlocks(events)) {
      const s = await pc.reader.poolSnapshot(BigInt(b));
      await insertSnapshot(tx, snapshotRow(tsOf(pc, b), b, "event", s));
      if (s) pc.notes.push(poolMsg(b, s));
    }
  },
};

/** Every 5 minutes: a snapshot at the indexed head. */
export const poolTickJob: Job = {
  name: "pool.tick",
  everyMs: 300_000,
  async run(ix: IndexerCtx) {
    const c = await getCursor(ix.db);
    if (!c) return;
    const [s, h] = await Promise.all([ix.reader.poolSnapshot(c.block), ix.reader.block(c.block)]);
    // A reorg between the reads and the insert would leave a snapshot of a block that is gone.
    if (h.hash !== c.hash) return;
    await ix.db.transaction(async (tx) => {
      await insertSnapshot(
        tx,
        snapshotRow(new Date(h.timestamp * 1_000), Number(c.block), "tick", s),
      );
      if (s)
        await tx.execute(
          dsql`select pg_notify(${CHANNEL}, ${encodeNotify(poolMsg(Number(c.block), s))})`,
        );
    });
  },
};
