import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CHANNEL, refreshPrice1m } from "@closari/db";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import { acct, type Chain, deployLocal, startAnvil } from "@closari/keeper/anvil";
import type { Address } from "viem";
import { loadIndexerConfig } from "../../src/config.ts";
import { openIndexer } from "../../src/indexer.ts";
import { buy, dump, send, T0, usdgAbi, waitFor } from "../support/index.ts";

const PORT = Number(process.env.REORG_TEST_RPC_PORT ?? 18601);
const log = () => {};

describe.skipIf(noPg())("reorg on anvil (spec §12)", () => {
  let chain: Chain;
  let factory: Address;
  let usdg: Address;
  const dbs: TestDb[] = [];
  const db = async () => {
    const t = await freshDatabase();
    dbs.push(t);
    return t;
  };
  const cfg = (url: string, extra: Record<string, string> = {}) =>
    loadIndexerConfig({
      DATABASE_URL: url,
      RPC_URL: chain.rpc,
      FACTORY_ADDRESS: factory,
      START_BLOCK: "1",
      ...extra,
    });

  beforeAll(async () => {
    chain = await startAnvil(PORT, T0);
    await chain.at(T0 + 1);
    factory = await deployLocal(chain.rpc, ["NVDA"]);
    const t = await db();
    const ix = await openIndexer(cfg(t.url), { log });
    usdg = ix.ctx.contracts.usdg;
    for (const i of [6, 7])
      await send(chain, acct(0), usdg, usdgAbi, "mint", [acct(i).address, 1_000_000_000_000n]);
    await ix.close();
  }, 600_000);

  afterAll(async () => {
    for (const t of dbs) await t.drop();
    await chain?.stop();
  });

  const tradable = async (t: TestDb): Promise<Address[]> =>
    (
      await t.sql`select '0x' || encode(address, 'hex') as a from markets where kind <> 2 order by slot limit 2`
    ).map((r) => r.a as Address);
  const tradesOf = async (t: TestDb, i: number) =>
    (
      await t.sql`select count(*)::int as n from trades where owner = ${Buffer.from(acct(i).address.slice(2), "hex")}`
    )[0]?.n;

  test("an indexer start on an archive RPC queues capped settlement records again; a non-archive start does not", async () => {
    const seed = async (t: TestDb) => {
      await t.sql`insert into service_state (key, value) values
        ('indexer.proofShort:0xaa:1', '{"n":8,"stop":"cap"}'::jsonb),
        ('indexer.proofShort:0xaa:2', '{"n":0,"stop":"sameBlock"}'::jsonb),
        ('indexer.proofShort:0xaa:3', '{"n":3}'::jsonb)`;
      await t.sql`insert into alerts (key, code, severity, source, msg, detail, first_seen, last_seen, count)
        values ('proofLevelStuck:0xaa:1', 'proofLevelStuck', 'warn', 'indexer', 'stuck', '{}', now(), now(), 1)`;
    };
    const state = async (t: TestDb) =>
      (
        await t.sql`select key from service_state where key like 'indexer.proofShort:%' order by key`
      ).map((r) => r.key as string);
    const stuckOpen = async (t: TestDb) =>
      (
        await t.sql`select count(*)::int as n from alerts where code = 'proofLevelStuck' and resolved_at is null`
      )[0]?.n;
    // Anvil serves historical state.
    const t = await db();
    await seed(t);
    const ix = await openIndexer(cfg(t.url, { RPC_ARCHIVE: "true" }), { log });
    await ix.close();
    expect(await state(t)).toEqual(["indexer.proofShort:0xaa:2", "indexer.proofShort:0xaa:3"]);
    expect(await stuckOpen(t)).toBe(0);
    const n = await db();
    await seed(n);
    const ixN = await openIndexer(cfg(n.url, { RPC_ARCHIVE: "false" }), { log });
    await ixN.close();
    expect((await state(n)).length).toBe(3);
    expect(await stuckOpen(n)).toBe(1);
  }, 300_000);

  test("the reconciler finds the fork, deletes and re-ingests; the tables equal a fresh index; the stream gets reorg", async () => {
    const t = await db();
    const ix = await openIndexer(cfg(t.url), { log });
    await ix.tick();
    const [m0, m1] = await tradable(t);
    const snap = await chain.test.snapshot();
    await buy(chain, acct(6), usdg, m0 as Address, 1, 5_000_000n);
    await ix.tick();
    expect(await tradesOf(t, 6)).toBe(1);
    await chain.test.revert({ id: snap });
    await buy(chain, acct(7), usdg, m1 as Address, 0, 7_000_000n);
    await buy(chain, acct(7), usdg, m1 as Address, 0, 3_000_000n);
    const got: string[] = [];
    const sub = await t.sql.listen(CHANNEL, (p) => got.push(p));
    await ix.tick();
    await waitFor(() => got.some((p) => JSON.parse(p).type === "reorg"), "the reorg notification");
    await sub.unlisten();
    expect(await tradesOf(t, 6)).toBe(0);
    expect(await tradesOf(t, 7)).toBe(2);
    const fresh = await db();
    const ix2 = await openIndexer(cfg(fresh.url), { log });
    await ix2.tick();
    // The chart table follows the trades: a refresh that ran before the re-ingested trades of the same minute shows
    // them only after its next run. rewind.test.ts covers the indexer's own refresh; here both sides are brought up.
    for (const { sql } of [t, fresh])
      expect(await refreshPrice1m(sql, null, { attempts: 100, backoffMs: 50 })).toBe(true);
    expect(await dump(t.sql)).toEqual(await dump(fresh.sql));
    await ix.close();
    await ix2.close();
  }, 300_000);

  test("a mismatch older than the window stops ingestion with reorgBeyondWindow", async () => {
    const t = await db();
    const ix = await openIndexer(cfg(t.url, { REORG_WINDOW: "2" }), { log });
    await ix.tick();
    const snap = await chain.test.snapshot();
    for (let i = 0; i < 4; i++) await chain.test.mine({ blocks: 1 });
    await ix.tick();
    await chain.test.revert({ id: snap });
    await chain.test.increaseTime({ seconds: 600 });
    for (let i = 0; i < 6; i++) await chain.test.mine({ blocks: 1 });
    expect((await ix.tick()).halted).toBe(true);
    const [a] =
      await t.sql`select severity, resolved_at from alerts where key = 'reorgBeyondWindow'`;
    expect(a).toEqual({ severity: "critical", resolved_at: null });
    const before = (await t.sql`select block from indexer_cursor`)[0]?.block;
    expect((await ix.tick()).halted).toBe(true);
    expect((await t.sql`select block from indexer_cursor`)[0]?.block).toBe(before);
    await ix.close();
  }, 300_000);

  test("a fork repaired at the window edge by the fallback raises the warn alert reorgNearWindow, not a halt", async () => {
    const t = await db();
    const ix = await openIndexer(cfg(t.url, { REORG_WINDOW: "2" }), { log });
    await ix.tick();
    const base = Number((await t.sql`select block from indexer_cursor`)[0]?.block);
    const snap = await chain.test.snapshot();
    for (let i = 0; i < 4; i++) await chain.test.mine({ blocks: 1 });
    await ix.tick();
    // Only the cursor block and the pre-fork history keep a stored hash: the window has no edge row.
    await t.sql`delete from block_hashes where number > ${base} and number < (select block from indexer_cursor)`;
    await chain.test.revert({ id: snap });
    await chain.test.increaseTime({ seconds: 600 });
    for (let i = 0; i < 6; i++) await chain.test.mine({ blocks: 1 });
    expect((await ix.tick()).halted).toBe(false);
    const [a] = await t.sql`select severity, resolved_at from alerts where key = 'reorgNearWindow'`;
    expect(a).toEqual({ severity: "warn", resolved_at: null });
    // The next reconcile finds the chain and the cursor in agreement again: the warn resolves.
    await ix.tick();
    const [b] = await t.sql`select resolved_at from alerts where key = 'reorgNearWindow'`;
    expect(b?.resolved_at).not.toBeNull();
    expect((await t.sql`select 1 from alerts where key = 'reorgBeyondWindow'`).length).toBe(0);
    await ix.close();
  }, 300_000);
});
