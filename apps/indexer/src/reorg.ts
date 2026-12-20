import {
  CHANNEL,
  EVENT_TABLES,
  encodeNotify,
  getState,
  HYPERTABLES,
  REORG_DELETES,
  refreshPrice1m,
  schema,
  setState,
  type Tx,
} from "@closari/db";
import { mapLimit } from "@closari/service";
import { and, desc, sql as dsql, eq, gte, lt, lte } from "drizzle-orm";
import { type Address, BaseError, BlockNotFoundError, getAddress, type Hex } from "viem";
import { type IndexerCtx, type Job, newTouched, type Touched } from "./context.ts";
import { refreshTouched } from "./derived/refresh.ts";
import { reloadKnownState } from "./known.ts";
import { getCursor, setCursor, setHalted } from "./meta.ts";

export type ReconcileResult = "ok" | "rewound" | "halted" | "retry";
const addr = (b: Uint8Array) => getAddress(`0x${Buffer.from(b).toString("hex")}`);
const k = (...p: (string | number)[]) => p.join("|");
const HYPER = new Set<string>(HYPERTABLES);
/** Event tables with a `tx` column: a page finding keyed to one of their transactions dies with the row. */
const TX_TABLES = EVENT_TABLES.filter((t) => t !== "price_points" && t !== "proof_bundles");

/** The chain no longer has the stored hash just below the fork: a rewind there would keep rows of a dead branch. */
export class ForkBelowError extends Error {
  constructor(
    readonly fork: number,
    readonly anchor: number,
  ) {
    super(
      `the fork is below ${fork}: the stored hash of block ${anchor} is not the chain's; resync from an earlier block`,
    );
    this.name = "ForkBelowError";
  }
}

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

async function halt(ix: IndexerCtx, cursor: number, oldest: number): Promise<"halted"> {
  await setHalted(ix.sql, { block: oldest, reason: "reorgBeyondWindow" });
  await ix.alerts.raise(
    "reorgBeyondWindow",
    "reorgBeyondWindow",
    "critical",
    "a reorg deeper than REORG_WINDOW: ingestion stopped until --resync-from",
    { cursor, oldestChecked: oldest, window: ix.cfg.reorgWindow },
  );
  return "halted";
}

/** Spec §6.4. The cursor block's hash commits to every block below it, so a match there means no reorg; on a
 *  mismatch the stored hashes in the window (ingest always stores the window's lower edge) find the fork. A
 *  mismatch at the window's lower edge is deeper than the window: ingestion halts until `--resync-from`. When the
 *  window has no stored hash at its edge (a database from before the edge rows, or pruned history), the newest
 *  stored block below it is checked before halting; when the window reaches below START_BLOCK, everything indexed
 *  is inside it and the rewind goes to START_BLOCK. If the chain moves again while the rewind is prepared, nothing is
 *  written and the next tick tries again ("retry"). */
export async function reconcile(ix: IndexerCtx): Promise<ReconcileResult> {
  await setState(ix.sql, "indexer.lastReconcile", Math.floor(Date.now() / 1_000));
  const cur = await getCursor(ix.db);
  if (!cur) return "ok";
  const cursor = Number(cur.block);
  if ((await hashAt(ix, cursor)) === cur.hash) {
    // A repaired near-window fork is over once the chain agrees with the cursor again.
    await ix.alerts.clear("reorgNearWindow");
    return "ok";
  }
  const start = Number(ix.cfg.startBlock);
  const lo = cursor - ix.cfg.reorgWindow;
  const stored = await ix.db
    .select()
    .from(schema.blockHashes)
    .where(gte(schema.blockHashes.number, lo))
    .orderBy(desc(schema.blockHashes.number));
  const now = await mapLimit(stored, ix.cfg.rpcConcurrency, (s) => hashAt(ix, s.number));
  const i = stored.findIndex((s, j) => now[j] === s.hash);
  let fork: number | null = i === -1 ? null : (stored[i] as { number: number }).number + 1;
  const oldest = stored.at(-1)?.number ?? cursor;
  if (fork === null) {
    if (lo < start) fork = start;
    else if (oldest > lo) {
      const [below] = await ix.db
        .select()
        .from(schema.blockHashes)
        .where(lt(schema.blockHashes.number, lo))
        .orderBy(desc(schema.blockHashes.number))
        .limit(1);
      if (below && (await hashAt(ix, below.number)) === below.hash) fork = below.number + 1;
    }
  }
  if (fork === null) return halt(ix, cursor, oldest);
  ix.log("warn", "reorg", { fork, cursor });
  try {
    await rewind(ix, fork);
  } catch (e) {
    if (!(e instanceof ForkBelowError)) throw e;
    ix.log("warn", "the chain moved while a reorg was repaired: retrying next tick", { fork });
    return "retry";
  }
  // The fallbacks can repair a fork about twice the window deep: not a halt, but the operator should know.
  if (fork <= lo)
    await ix.alerts.raise(
      "reorgNearWindow",
      "reorgNearWindow",
      "warn",
      "a reorg was repaired at or below the lower edge of REORG_WINDOW",
      { fork, cursor, window: ix.cfg.reorgWindow },
    );
  return "rewound";
}

/** The state keys of every event row at or above the fork (`since`: the hypertable time bound, when usable). */
export async function touchedFrom(
  tx: Tx,
  fork: number,
  since: Date | null = null,
): Promise<Touched> {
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
    dsql`select distinct market as m, owner as o, builder as b from trades where block >= ${fork}${tsBound(since)}`,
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

/** ` and ts >= '<iso>'` for a hypertable query, or nothing. The ISO text comes from a Date, so it is safe to inline;
 *  a constant lets the planner exclude older chunks. */
const tsBound = (since: Date | null) =>
  dsql.raw(since ? ` and ts >= '${since.toISOString()}'::timestamptz` : "");

/** The hypertable time bound for a rewind to `fork`: the earliest stored block time at or above the fork. Every
 *  event row's block (and every snapshot's read block, the cursor's included) has a block_hashes row with the same
 *  time, unless pruning (spec §5.1) removed it. So the bound is used only when a stored block below the fork shows
 *  that nothing at or above it was pruned; otherwise (and at or below START_BLOCK) the deletes use the block alone. */
async function forkTime(tx: Tx, fork: number): Promise<Date | null> {
  const [r] = (await tx.execute(
    dsql`select (select extract(epoch from min(ts))::text from block_hashes where number >= ${fork}) as s,
                exists (select 1 from block_hashes where number < ${fork}) as below`,
  )) as unknown as { s: string | null; below: boolean }[];
  return r?.below && r.s ? new Date(Number(r.s) * 1_000) : null;
}

/** The current chain's header just below the fork, after checking that the newest stored hash at or below fork − 1
 *  is still the chain's (else ForkBelowError: the fork is deeper than asked). Null when fork − 1 is before
 *  START_BLOCK. */
async function anchorAt(
  ix: IndexerCtx,
  fork: number,
): Promise<{ hash: Hex; timestamp: number } | null> {
  const start = Number(ix.cfg.startBlock);
  if (fork - 1 < start) return null;
  const prev = await ix.reader.block(BigInt(fork - 1));
  const [a] = await ix.db
    .select()
    .from(schema.blockHashes)
    .where(and(lte(schema.blockHashes.number, fork - 1), gte(schema.blockHashes.number, start)))
    .orderBy(desc(schema.blockHashes.number))
    .limit(1);
  if (a) {
    const now = a.number === fork - 1 ? prev.hash : await hashAt(ix, a.number);
    if (now !== a.hash) throw new ForkBelowError(fork, a.number);
  }
  return prev;
}

/** One transaction: resolve the page findings of the orphaned transactions, delete every chain row from the fork
 *  (on the hypertables also bounded by the fork's block time when that is safe), recompute the touched state from
 *  the event rows that remain, move the cursor to fork − 1 and send `reorg`. Then the in-memory market set and
 *  ticker book are rebuilt from the database; price_1m is refreshed by aggregateJob after the re-ingestion. Throws
 *  ForkBelowError, writing nothing, when the stored hash below the fork is no longer the chain's. */
export async function rewind(ix: IndexerCtx, fork: number): Promise<void> {
  const prev = await anchorAt(ix, fork);
  await ix.db.transaction(async (tx) => {
    const since = await forkTime(tx, fork);
    // price_1m from the common ancestor's time: no row of either branch at or above the fork is older (and the
    // whole history when the fork is at START_BLOCK).
    const refreshFrom = prev
      ? Math.min(prev.timestamp, since ? Math.floor(since.getTime() / 1_000) : prev.timestamp)
      : 0;
    const touched = await touchedFrom(tx, fork, since);
    // Retry state and the "bytes permanently unavailable" alert of every bundle this rewind deletes go with it: a
    // rebuilt bundle starts its retries afresh. (Bundles below: block >= fork, built_block >= fork, touched days.)
    await tx.execute(dsql`delete from service_state where key in (
        select 'indexer.bundleRetry:0x' || encode(token, 'hex') || ':' || day_id from proof_bundles
        where block >= ${fork} or built_block >= ${fork})`);
    await tx.execute(dsql`update alerts set resolved_at = now() where resolved_at is null
        and lower(key) in (select 'proofbytesunavailable:0x' || encode(token, 'hex') || ':' || day_id
          from proof_bundles where block >= ${fork} or built_block >= ${fork})`);
    for (const s of touched.settlements) {
      const [token, day] = s.split("|") as [Address, string];
      await tx.execute(
        dsql`delete from service_state where key = ${`indexer.bundleRetry:${token.toLowerCase()}:${day}`}`,
      );
      await tx.execute(
        dsql`update alerts set resolved_at = now() where resolved_at is null
          and lower(key) = ${`proofbytesunavailable:${token.toLowerCase()}:${day}`}`,
      );
      await tx
        .delete(schema.proofBundles)
        .where(
          and(eq(schema.proofBundles.token, token), eq(schema.proofBundles.dayId, Number(day))),
        );
    }
    // A bundle built at or after the fork may hold market states or update rows of the dead branch (its own day
    // can sit wholly below the fork): it goes too, and bundleJob rebuilds it from the recomputed state. The
    // submissions' update_* columns die with their rows; pyth_updates and proof_bundles go with REORG_DELETES.
    await tx.delete(schema.proofBundles).where(gte(schema.proofBundles.builtBlock, fork));
    // Page findings are keyed `<code>:…:<tx>:<logIndex>`: those of orphaned transactions are resolved.
    const orphans = TX_TABLES.map(
      (t) =>
        `select '0x' || encode(tx, 'hex') as t from ${t} where block >= ${fork}${HYPER.has(t) && since ? ` and ts >= '${since.toISOString()}'::timestamptz` : ""}`,
    ).join(" union ");
    await tx.execute(
      dsql.raw(`update alerts a set resolved_at = now()
        where a.resolved_at is null and a.source = 'indexer'
          and exists (select 1 from (${orphans}) o where a.key like '%:' || o.t || ':%')`),
    );
    for (const { table, column } of REORG_DELETES) {
      const bound = HYPER.has(table) ? tsBound(since) : dsql.raw("");
      await tx.execute(
        dsql`delete from ${dsql.identifier(table)} where ${dsql.identifier(column)} >= ${fork}${bound}`,
      );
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
    // price_1m is rebuilt from the fork's time by aggregateJob after the tick has re-ingested (CALL cannot run in a
    // transaction, and rows re-inserted below the aggregate's watermark show only after a refresh). The marker is
    // committed with the rewind, so a crash cannot lose it.
    await tx.execute(dsql`insert into service_state (key, value, updated_at)
        values (${AGGREGATE_FROM}, to_jsonb(${String(refreshFrom)}::bigint), now())
        on conflict (key) do update set updated_at = now(),
          value = to_jsonb(least((service_state.value #>> '{}')::bigint, (excluded.value #>> '{}')::bigint))`);
  });
  await reloadKnownState(ix);
}

/** service_state key: the unix time from which price_1m must be refreshed after a rewind. */
export const AGGREGATE_FROM = "indexer.aggregateFrom";

/** After a rewind (each tick, after ingestion): refreshes price_1m from the fork's time, then drops the marker unless
 *  a newer rewind moved it. The background policy may be refreshing at the same moment (Postgres 55P03): a few
 *  retries, then the job fails and the marker stays for the next tick. */
export const aggregateJob: Job = {
  name: "price1m.afterReorg",
  everyMs: 0,
  async run(ix: IndexerCtx) {
    const from = await getState<number>(ix.sql, AGGREGATE_FROM);
    if (from === null) return;
    for (let i = 0; ; i++) {
      try {
        await refreshPrice1m(ix.sql, Number(from) > 0 ? Number(from) : null);
        break;
      } catch (e) {
        if ((e as { code?: string }).code !== "55P03" || i >= 4) throw e;
        await Bun.sleep(250 * (i + 1));
      }
    }
    await ix.sql`delete from service_state where key = ${AGGREGATE_FROM} and value = to_jsonb(${String(from)}::bigint)`;
  },
};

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
