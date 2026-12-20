import {
  CHANNEL,
  encodeNotify,
  HYPERTABLES,
  REORG_DELETES,
  refreshPrice1m,
  schema,
  setState,
  type Tx,
} from "@closari/db";
import { mapLimit } from "@closari/service";
import { and, desc, sql as dsql, eq, gte } from "drizzle-orm";
import { type Address, BaseError, BlockNotFoundError, getAddress, type Hex } from "viem";
import { type IndexerCtx, newTouched, type Touched } from "./context.ts";
import { refreshTouched } from "./derived/refresh.ts";
import { reloadKnownState } from "./known.ts";
import { getCursor, setCursor, setHalted } from "./meta.ts";

export type ReconcileResult = "ok" | "rewound" | "halted";
const addr = (b: Uint8Array) => getAddress(`0x${Buffer.from(b).toString("hex")}`);
const k = (...p: (string | number)[]) => p.join("|");
const HYPER = new Set<string>(HYPERTABLES);

const notFound = (e: unknown) =>
  e instanceof BaseError && e.walk((x) => x instanceof BlockNotFoundError) !== null;

/** The block's hash now, or null when the chain no longer has a block at that height. Any other error (a network
 *  failure, a rate limit) is thrown: it must never pass for a reorg. */
async function hashAt(ix: IndexerCtx, n: number): Promise<Hex | null> {
  try {
    return (await ix.reader.block(BigInt(n))).hash;
  } catch (e) {
    if (notFound(e)) return null;
    throw e;
  }
}

/** Spec §6.4. The cursor block's hash commits to every block below it, so a match there means no reorg; on a
 *  mismatch the stored hashes in the window find the fork. A mismatch at the oldest stored block in the window is
 *  deeper than the window: ingestion halts until `--resync-from`. */
export async function reconcile(ix: IndexerCtx): Promise<ReconcileResult> {
  await setState(ix.sql, "indexer.lastReconcile", Math.floor(Date.now() / 1_000));
  const cur = await getCursor(ix.db);
  if (!cur) return "ok";
  if ((await hashAt(ix, Number(cur.block))) === cur.hash) return "ok";
  const lo = Number(cur.block) - ix.cfg.reorgWindow;
  const stored = await ix.db
    .select()
    .from(schema.blockHashes)
    .where(gte(schema.blockHashes.number, lo))
    .orderBy(desc(schema.blockHashes.number));
  const now = await mapLimit(stored, ix.cfg.rpcConcurrency, (s) => hashAt(ix, s.number));
  const i = stored.findIndex((s, j) => now[j] === s.hash);
  if (i === -1) {
    const oldest = stored.at(-1)?.number ?? Number(cur.block);
    await setHalted(ix.sql, { block: oldest, reason: "reorgBeyondWindow" });
    await ix.alerts.raise(
      "reorgBeyondWindow",
      "reorgBeyondWindow",
      "critical",
      "a reorg deeper than REORG_WINDOW: ingestion stopped until --resync-from",
      { cursor: Number(cur.block), oldestChecked: oldest, window: ix.cfg.reorgWindow },
    );
    return "halted";
  }
  const fork = (stored[i] as { number: number }).number + 1;
  ix.log("warn", "reorg", { fork, cursor: Number(cur.block) });
  await rewind(ix, fork);
  return "rewound";
}

/** The state keys of every event row at or above the fork. */
export async function touchedFrom(tx: Tx, fork: number): Promise<Touched> {
  const t = newTouched();
  const q = async <T>(s: ReturnType<typeof dsql>) => (await tx.execute(s)) as unknown as T[];
  for (const r of await q<{ kind: string; args: Record<string, unknown> }>(
    dsql`select kind, args from config_events where block >= ${fork}`,
  )) {
    if (r.kind === "AssetSet") t.assets.add(getAddress(r.args.token as string));
    if (r.kind === "SessionSet" || r.kind === "SkipSet") t.days.add(Number(r.args.dayId));
    if (r.kind === "GuardianVoided") t.markets.add(getAddress(r.args.market as string));
  }
  for (const r of await q<{ d: number }>(
    dsql`select day_id as d from listings where block >= ${fork}`,
  ))
    t.days.add(Number(r.d));
  for (const r of await q<{ m: Buffer }>(
    dsql`select distinct market as m from market_events where block >= ${fork}`,
  )) {
    t.markets.add(addr(r.m));
    t.pnlMarkets.add(addr(r.m));
  }
  for (const r of await q<{ m: Buffer; o: Buffer; b: Buffer | null }>(
    dsql`select distinct market as m, owner as o, builder as b from trades where block >= ${fork}`,
  )) {
    t.positions.add(k(addr(r.m), addr(r.o)));
    t.pnl.add(k(addr(r.m), addr(r.o)));
    t.markets.add(addr(r.m));
    if (r.b) t.builders.add(k(addr(r.b), addr(r.m)));
  }
  for (const r of await q<{ m: Buffer; a: Buffer }>(
    dsql`select distinct market as m, account as a from claim_events where block >= ${fork}`,
  )) {
    t.claims.add(k(addr(r.m), addr(r.a)));
    t.pnl.add(k(addr(r.m), addr(r.a)));
  }
  for (const r of await q<{ t: Buffer; d: number; k: number }>(dsql`
      select token as t, day_id as d, kind as k from settlement_submissions where block >= ${fork}
      union select token, day_id, kind from settlement_finals where block >= ${fork}
      union select token, day_id, 0 from cross_checks where block >= ${fork}`))
    t.settlements.add(k(addr(r.t), Number(r.d), Number(r.k)));
  for (const r of await q<{ id: string | null; m: Buffer | null }>(
    dsql`select request_id::text as id, market as m from pool_events where block >= ${fork}`,
  )) {
    if (r.id) t.requests.add(BigInt(r.id));
    if (r.m) t.markets.add(addr(r.m));
  }
  // A WithdrawDeferred names no request: the request is the WithdrawProcessed in the same transaction, which is
  // at or above the fork too (same block), so it is already in `requests`.
  for (const r of await q<{ m: Buffer }>(
    dsql`select market as m from fee_distributions where block >= ${fork}`,
  )) {
    t.markets.add(addr(r.m));
    t.builderMarkets.add(addr(r.m));
  }
  for (const r of await q<{ a: Buffer; f: Record<string, boolean> | null }>(
    dsql`select account as a, args->'flags' as f from router_events where kind = 'BuilderClaimed' and block >= ${fork}`,
  ))
    for (const m of Object.keys(r.f ?? {})) t.builders.add(k(addr(r.a), getAddress(m)));
  return t;
}

/** The earliest stored block time at or above the fork. Every event row's block (and every snapshot's read block,
 *  the cursor's included) has a block_hashes row with the same time, so no row at or above the fork is older. */
async function forkTime(tx: Tx, fork: number): Promise<Date | null> {
  const [r] = (await tx.execute(
    dsql`select extract(epoch from min(ts))::text as s from block_hashes where number >= ${fork}`,
  )) as unknown as { s: string | null }[];
  return r?.s ? new Date(Number(r.s) * 1_000) : null;
}

/** One transaction: delete every chain row from the fork (on the hypertables also bounded by the fork's block
 *  time), recompute the touched state from the event rows that remain, move the cursor to fork − 1 and send
 *  `reorg`. Then the in-memory market set and ticker book are rebuilt from the database, and price_1m is refreshed
 *  from the fork's time. */
export async function rewind(ix: IndexerCtx, fork: number): Promise<void> {
  const prev =
    fork - 1 >= Number(ix.cfg.startBlock) ? await ix.reader.block(BigInt(fork - 1)) : null;
  const from = await ix.db.transaction(async (tx) => {
    const since = await forkTime(tx, fork);
    const touched = await touchedFrom(tx, fork);
    for (const s of touched.settlements) {
      const [token, day] = s.split("|") as [Address, string];
      await tx
        .delete(schema.proofBundles)
        .where(
          and(eq(schema.proofBundles.token, token), eq(schema.proofBundles.dayId, Number(day))),
        );
    }
    for (const { table, column } of REORG_DELETES) {
      const bound =
        HYPER.has(table) && since ? ` and ts >= '${since.toISOString()}'::timestamptz` : "";
      await tx.execute(dsql.raw(`delete from ${table} where ${column} >= ${fork}${bound}`));
    }
    await tx.execute(dsql`delete from block_hashes where number >= ${fork}`);
    await refreshTouched(tx, touched);
    if (prev) {
      // The cursor block keeps a stored hash and time (a later reconcile and forkTime rely on it).
      const ts = new Date(prev.timestamp * 1_000);
      await tx
        .insert(schema.blockHashes)
        .values({ number: fork - 1, hash: prev.hash, ts })
        .onConflictDoUpdate({ target: schema.blockHashes.number, set: { hash: prev.hash, ts } });
      await setCursor(tx, BigInt(fork - 1), prev.hash);
    } else await tx.delete(schema.indexerCursor).where(eq(schema.indexerCursor.stream, "main"));
    await tx.execute(
      dsql`select pg_notify(${CHANNEL}, ${encodeNotify({ type: "reorg", fromBlock: fork })})`,
    );
    return since;
  });
  await reloadKnownState(ix);
  // CALL cannot run in a transaction: the aggregate is rebuilt from the fork's time after the commit.
  if (from) await refreshAggregate(ix, from);
}

/** The background policy may be refreshing at the same moment (Postgres 55P03): retry a few times, then leave the
 *  deleted range to that policy, which reads the same invalidations (its start_offset is NULL). */
async function refreshAggregate(ix: IndexerCtx, from: Date): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await refreshPrice1m(ix.sql, from);
      return;
    } catch (e) {
      if ((e as { code?: string }).code !== "55P03") throw e;
      if (i >= 4) {
        ix.log("warn", "price_1m refresh after a reorg left to the background policy", {
          from: Math.floor(from.getTime() / 1_000),
        });
        return;
      }
      await Bun.sleep(250 * (i + 1));
    }
  }
}

/** `--resync-from <block>`: rewind there and lift the halt. The block must be at or after START_BLOCK and no later
 *  than the block after the cursor: a resync never skips a block. */
export async function resyncFrom(ix: IndexerCtx, block: number): Promise<void> {
  const c = await getCursor(ix.db);
  const top = c ? Number(c.block) + 1 : Number(ix.cfg.startBlock);
  if (!Number.isInteger(block) || block < Number(ix.cfg.startBlock) || block > top)
    throw new RangeError(
      `--resync-from needs a block from START_BLOCK (${ix.cfg.startBlock}) to the block after the cursor (${top})`,
    );
  await rewind(ix, block);
  await setHalted(ix.sql, null);
  await ix.alerts.clear("reorgBeyondWindow");
}
