import {
  CHAIN_TABLES,
  type Db,
  getState,
  SCHEMA_VERSION,
  type Sql,
  schema,
  setState,
  type Tx,
} from "@closari/db";
import { eq } from "drizzle-orm";
import { type Address, getAddress, type Hex } from "viem";
import { AGGREGATE_FROM } from "./aggregate.ts";

export class MetaMismatchError extends Error {
  constructor(what: string) {
    super(
      `this database belongs to another deployment (${what}); run with --reset after a redeploy`,
    );
    this.name = "MetaMismatchError";
  }
}

/** The staked token is the one address that the factory does not fix: staking can be deployed after everything else. Then it
 *  is stored, once, and the database goes on: the staking contract's address was among the event sources from the start, so
 *  none of its events is missing. Any other change means other contracts. */
function clsrChange(stored: string | null, now: string | null): "same" | "found" {
  if (stored === now || (stored !== null && now !== null && getAddress(stored) === getAddress(now)))
    return "same";
  if (stored === null) return "found";
  throw new MetaMismatchError(
    now === null ? "its staking contract is gone from the chain" : `staked token ${stored}`,
  );
}

/** D8: the earliest run records chain id, factory and start block; later runs must match all three, and the staked token
 *  once there is one. */
export async function checkMeta(
  db: Db,
  want: {
    chainId: number;
    factory: Address;
    startBlock: bigint;
    contracts: Record<string, string | null>;
  },
): Promise<"created" | "ok"> {
  const [m] = await db.select().from(schema.indexerMeta).where(eq(schema.indexerMeta.id, 1));
  if (!m) {
    await db.insert(schema.indexerMeta).values({
      id: 1,
      chainId: want.chainId,
      factory: want.factory,
      startBlock: Number(want.startBlock),
      schemaVersion: SCHEMA_VERSION,
      contracts: want.contracts,
    });
    return "created";
  }
  if (m.chainId !== want.chainId)
    throw new MetaMismatchError(`chain ${m.chainId}, not ${want.chainId}`);
  if (getAddress(m.factory) !== getAddress(want.factory))
    throw new MetaMismatchError(`factory ${m.factory}`);
  if (BigInt(m.startBlock) !== want.startBlock)
    throw new MetaMismatchError(`start block ${m.startBlock}`);
  // A database of an earlier build, or of a chain whose staking came with the rest, has a token here.
  if (clsrChange(m.contracts.clsr ?? null, want.contracts.clsr ?? null) === "found")
    await db
      .update(schema.indexerMeta)
      .set({ contracts: { ...m.contracts, clsr: want.contracts.clsr ?? null } })
      .where(eq(schema.indexerMeta.id, 1));
  if (m.schemaVersion !== SCHEMA_VERSION)
    await db
      .update(schema.indexerMeta)
      .set({ schemaVersion: SCHEMA_VERSION })
      .where(eq(schema.indexerMeta.id, 1));
  return "ok";
}

export async function getCursor(db: Db | Tx): Promise<{ block: bigint; hash: Hex } | null> {
  const [c] = await db
    .select()
    .from(schema.indexerCursor)
    .where(eq(schema.indexerCursor.stream, "main"));
  return c ? { block: BigInt(c.block), hash: c.hash } : null;
}

export async function setCursor(tx: Tx, block: bigint, hash: Hex): Promise<void> {
  await tx
    .insert(schema.indexerCursor)
    .values({ stream: "main", block: Number(block), hash })
    .onConflictDoUpdate({
      target: schema.indexerCursor.stream,
      set: { block: Number(block), hash, updatedAt: new Date() },
    });
}

/** `--reset` after a devnet redeploy: every chain table (not the API's), plus the indexer's alerts and halt flag. The
 *  aggregate still shows the minutes of the trades that are gone: a refresh of all of it is due from here on. */
export async function resetChainTables(sql: Sql): Promise<void> {
  await sql.begin(async (tx) => {
    await tx.unsafe(`truncate ${CHAIN_TABLES.join(", ")}`);
    await tx`delete from alerts where source in ('indexer', 'monitor')`;
    await tx`delete from service_state where key like 'indexer.%'`;
    await tx`insert into service_state (key, value, updated_at)
      values (${AGGREGATE_FROM}, to_jsonb(0), clock_timestamp())`;
  });
}

export async function isHalted(sql: Sql): Promise<boolean> {
  return (await getState<{ block: number } | null>(sql, "indexer.halted")) !== null;
}

export async function setHalted(
  sql: Sql,
  v: { block: number; reason: string } | null,
): Promise<void> {
  if (v) await setState(sql, "indexer.halted", v);
  else await sql`delete from service_state where key = 'indexer.halted'`;
}
