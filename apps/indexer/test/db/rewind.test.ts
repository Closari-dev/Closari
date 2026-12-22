import { afterAll, describe, expect, test } from "bun:test";
import { CHANNEL, getState, refreshPrice1m } from "@closari/db";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import { AGGREGATE_FROM, aggregateDue } from "../../src/aggregate.ts";
import { installDerived } from "../../src/derived/install.ts";
import { ingestPage } from "../../src/ingest.ts";
import { isHalted } from "../../src/meta.ts";
import { reconcile, resyncFrom, rewind } from "../../src/reorg.ts";
import {
  aggregateRefreshed,
  blockHash,
  dump,
  SCENARIO as S,
  scenarioLogs,
  scenarioReader,
  T0,
  testCtx,
  txOf,
  waitFor,
} from "../support/index.ts";

const upTo = (from: number, to: number) =>
  scenarioLogs().filter((l) => Number(l.blockNumber) >= from && Number(l.blockNumber) <= to);
const b = (a: string) => Buffer.from(a.slice(2), "hex");

describe.skipIf(noPg())("rewind and reconcile (synthetic chain)", () => {
  const dbs: TestDb[] = [];
  const db = async () => {
    const t = await freshDatabase();
    dbs.push(t);
    return t;
  };
  afterAll(async () => {
    for (const t of dbs) await t.drop();
  });

  async function indexed(to: number, reader = scenarioReader(), window = 64) {
    const t = await db();
    const ix = await testCtx(t, reader);
    ix.cfg = { ...ix.cfg, reorgWindow: window };
    installDerived(ix);
    await ingestPage(ix, {
      from: 1n,
      to: BigInt(Math.min(to, 20)),
      logs: upTo(1, Math.min(to, 20)),
    });
    if (to > 20) await ingestPage(ix, { from: 21n, to: BigInt(to), logs: upTo(21, to) });
    // As after the catch-up. From here on price_1m holds these minutes, so a rewind that did not refresh it shows.
    expect(await refreshPrice1m(t.sql, null, { attempts: 100, backoffMs: 10 })).toBe(true);
    return { t, ix };
  }

  test("rewinding to block 21 gives the tables of an index that stopped at 20, and notifies reorg", async () => {
    const a = await indexed(S.lastBlock);
    const b20 = await indexed(20);
    const got: string[] = [];
    const sub = await a.t.sql.listen(CHANNEL, (p) => got.push(p));
    await rewind(a.ix, 21);
    const rest = ({ price_1m: _, ...tables }: Awaited<ReturnType<typeof dump>>) => tables;
    expect(rest(await dump(a.t.sql))).toEqual(rest(await dump(b20.t.sql)));
    await waitFor(
      () => got.some((p) => p === JSON.stringify({ type: "reorg", fromBlock: 21 })),
      "the reorg notification",
    );
    await sub.unlisten();
    // price_1m is refreshed from the fork's time by the job that runs after the tick's ingestion.
    expect(await getState<number>(a.t.sql, AGGREGATE_FROM)).toBe(T0 + 20 * 12); // the common ancestor (block 20)
    expect(await aggregateDue(a.t.sql)).toBe(true);
    await aggregateRefreshed(a.ix);
    expect(await dump(a.t.sql)).toEqual(await dump(b20.t.sql));
  });

  test("an orphaned Resolved and Swept roll the market back; P&L, claims and settlements follow", async () => {
    const a = await indexed(S.lastBlock);
    await rewind(a.ix, 25); // Swept (25) is orphaned; Resolved (23) and Distributed (24) stay
    const [m25] = await a.t
      .sql`select state, winner, swept, swept_to_pool, fees_pulled::text as f, final_block
      from markets where address = ${b(S.m0)}`;
    expect(m25).toEqual({
      state: 1,
      winner: 1,
      swept: false,
      swept_to_pool: null,
      f: "350000",
      final_block: "23",
    });
    await aggregateRefreshed(a.ix);
    expect(await dump(a.t.sql)).toEqual(await dump((await indexed(24)).t.sql));
    await rewind(a.ix, 23); // now Resolved, Voided and the close settlement are orphaned too
    const [m23] = await a.t
      .sql`select state, winner, settle_price8, final_block, swept, swept_to_pool, fees_pulled
      from markets where address = ${b(S.m0)}`;
    expect(m23).toEqual({
      state: 0,
      winner: null,
      settle_price8: null,
      final_block: null,
      swept: false,
      swept_to_pool: null,
      fees_pulled: null,
    });
    const [m2] = await a.t
      .sql`select state, void_reason, void_prices_wad from markets where address = ${b(S.m2)}`;
    expect(m2).toEqual({ state: 0, void_reason: null, void_prices_wad: null });
    expect(
      (await a.t.sql`select count(*)::int as n from pnl where result_at_final is not null`)[0]?.n,
    ).toBe(0);
    expect((await a.t.sql`select count(*)::int as n from claims`)[0]?.n).toBe(0);
    expect([
      ...(await a.t.sql`select kind, final, final_kind from settlements order by kind`),
    ]).toEqual([{ kind: 0, final: true, final_kind: "settled" }]);
    await aggregateRefreshed(a.ix);
    expect(await dump(a.t.sql)).toEqual(await dump((await indexed(22)).t.sql));
  });

  test("a rewind before the listing forgets the markets and the ticker in memory too", async () => {
    const a = await indexed(S.lastBlock);
    expect(a.ix.known.markets.size).toBe(3);
    expect(a.ix.tickers.has(S.token)).toBe(true);
    await rewind(a.ix, 11);
    expect(a.ix.known.markets.size).toBe(0);
    expect(a.ix.tickers.has(S.token)).toBe(false);
    expect((await a.t.sql`select count(*)::int as n from assets`)[0]?.n).toBe(0);
    expect((await a.t.sql`select count(*)::int as n from markets`)[0]?.n).toBe(0);
    expect(Number((await a.t.sql`select block from indexer_cursor`)[0]?.block)).toBe(10);
  });

  test("reconcile rewinds to just after the newest stored block whose hash still matches", async () => {
    const reader = scenarioReader();
    const a = await indexed(S.lastBlock, reader);
    expect(await reconcile(a.ix)).toBe("ok");
    for (let n = 30; n <= S.lastBlock; n++)
      reader.state.hashes.set(n, `0x${"ab".repeat(31)}${n.toString(16).padStart(2, "0")}`);
    expect(await reconcile(a.ix)).toBe("rewound");
    const [c] = await a.t.sql`select block from indexer_cursor`;
    expect(Number(c?.block)).toBe(29);
    const [ba] = await a.t.sql`select claimed from builder_accruals`;
    expect(ba?.claimed).toBe(false); // BuilderClaimed was at block 30
    expect(await reconcile(a.ix)).toBe("ok");
  });

  test("an RPC failure while checking is thrown, never taken for a reorg", async () => {
    const reader = scenarioReader();
    const a = await indexed(S.lastBlock, reader);
    a.ix.reader = {
      ...reader,
      block: async () => {
        throw new Error("connection refused");
      },
    };
    await expect(reconcile(a.ix)).rejects.toThrow(/connection refused/);
    expect(await isHalted(a.t.sql)).toBe(false);
    expect(Number((await a.t.sql`select block from indexer_cursor`)[0]?.block)).toBe(S.lastBlock);
  });

  test("a mismatch at the oldest stored block in the window halts ingestion; --resync-from lifts it", async () => {
    const reader = scenarioReader();
    const a = await indexed(S.lastBlock, reader, 5);
    for (let n = 1; n <= S.lastBlock; n++)
      reader.state.hashes.set(n, `0x${"cd".repeat(31)}${n.toString(16).padStart(2, "0")}`);
    expect(await reconcile(a.ix)).toBe("halted");
    expect(await isHalted(a.t.sql)).toBe(true);
    const [al] = await a.t.sql`select severity from alerts where key = 'reorgBeyondWindow'`;
    expect(al?.severity).toBe("critical");
    await expect(resyncFrom(a.ix, S.lastBlock + 2)).rejects.toThrow(/after the cursor/);
    // Every stored hash changed: a resync above START_BLOCK would keep rows of the dead branch.
    await expect(resyncFrom(a.ix, 30)).rejects.toThrow(/the fork is below 30/);
    expect(await isHalted(a.t.sql)).toBe(true);
    expect(Number((await a.t.sql`select block from indexer_cursor`)[0]?.block)).toBe(S.lastBlock);
    await resyncFrom(a.ix, 1);
    expect(await isHalted(a.t.sql)).toBe(false);
    const [r] = await a.t
      .sql`select resolved_at is not null as done from alerts where key = 'reorgBeyondWindow'`;
    expect(r?.done).toBe(true);
    expect((await a.t.sql`select count(*)::int as n from indexer_cursor`)[0]?.n).toBe(0);
    expect((await a.t.sql`select count(*)::int as n from trades`)[0]?.n).toBe(0);
    expect(await reconcile(a.ix)).toBe("ok");
  });

  const changed = (n: number, tag = "ab") =>
    `0x${tag.repeat(31)}${n.toString(16).padStart(2, "0")}` as const;
  const cursorOf = async (t: TestDb) =>
    Number((await t.sql`select block from indexer_cursor`)[0]?.block);

  test("a one-block reorg after a quiet stretch is repaired, not taken for one deeper than the window", async () => {
    const reader = scenarioReader();
    const t = await db();
    const ix = await testCtx(t, reader);
    ix.cfg = { ...ix.cfg, reorgWindow: 5 };
    installDerived(ix);
    await ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs: upTo(1, 25) });
    reader.state.hashes.set(S.lastBlock, changed(S.lastBlock));
    expect(await reconcile(ix)).toBe("rewound"); // the window's edge (35) was stored and still matches
    expect(await isHalted(t.sql)).toBe(false);
    expect(await cursorOf(t)).toBe(35);
    // A database without the edge row: the newest stored block below the window is checked before halting.
    await ingestPage(ix, { from: 36n, to: BigInt(S.lastBlock), logs: [] });
    await t.sql`delete from block_hashes where number between 26 and 39`;
    reader.state.hashes.set(S.lastBlock, changed(S.lastBlock, "cd"));
    expect(await reconcile(ix)).toBe("rewound");
    expect(await cursorOf(t)).toBe(25);
    expect(await isHalted(t.sql)).toBe(false);
  });

  test("--resync-from above the true fork is refused and leaves the stored hashes as they were", async () => {
    const reader = scenarioReader();
    const a = await indexed(S.lastBlock, reader);
    for (let n = 28; n <= S.lastBlock; n++) reader.state.hashes.set(n, changed(n));
    await expect(resyncFrom(a.ix, 35)).rejects.toThrow(/the fork is below 35/);
    expect(await cursorOf(a.t)).toBe(S.lastBlock);
    const [h] = await a.t.sql`select encode(hash, 'hex') as h from block_hashes where number = 33`;
    expect(`0x${h?.h}`).toBe(blockHash(33));
    expect((await a.t.sql`select count(*)::int as n from trades`)[0]?.n).toBe(4);
    await resyncFrom(a.ix, 28);
    expect(await cursorOf(a.t)).toBe(27);
  });

  test("a chain that moves again while the repair is prepared writes nothing; the tick skips and retries", async () => {
    const reader = scenarioReader();
    const a = await indexed(S.lastBlock, reader);
    for (let n = 30; n <= S.lastBlock; n++) reader.state.hashes.set(n, changed(n));
    let reads29 = 0;
    const block = reader.block;
    a.ix.reader = {
      ...reader,
      block: async (n) =>
        Number(n) === 29 && ++reads29 > 1 ? { hash: changed(29), timestamp: 1 } : block(n),
    };
    expect(await reconcile(a.ix)).toBe("retry");
    expect(await cursorOf(a.t)).toBe(S.lastBlock);
    expect((await a.t.sql`select count(*)::int as n from settlement_actions`)[0]?.n).toBe(3);
    reads29 = -100;
    expect(
      await (a.ix.beforeIngest[0] as (ix: typeof a.ix) => Promise<unknown>)(a.ix),
    ).toBeUndefined();
    expect(await cursorOf(a.t)).toBe(29);
  });

  test("block hashes are pruned below cursor − 10 × window; a resync below that deletes by block alone", async () => {
    const a = await indexed(S.lastBlock, scenarioReader(), 2);
    const [m] = await a.t.sql`select min(number)::int as n from block_hashes`;
    expect(m?.n).toBe(20);
    await resyncFrom(a.ix, 15);
    expect(await cursorOf(a.t)).toBe(14);
    await aggregateRefreshed(a.ix);
    expect(await dump(a.t.sql)).toEqual(await dump((await indexed(14)).t.sql));
  });

  test("a rewind resolves the open findings of the orphaned transactions only", async () => {
    const reader = scenarioReader();
    reader.state.requests.set(1n, {
      available: false,
      owner: null,
      requestedAt: null,
      receiver: null,
      shares: null,
    });
    const a = await indexed(S.lastBlock, reader);
    const open = async () =>
      (
        await a.t.sql`select key from alerts where code = 'readUnavailable' and resolved_at is null`
      ).map((r) => r.key);
    expect(await open()).toEqual([`readUnavailable:request:${txOf(18)}:0`]);
    await rewind(a.ix, 19);
    expect(await open()).toHaveLength(1);
    await rewind(a.ix, 18);
    expect(await open()).toEqual([]);
  });
});
