import { afterAll, describe, expect, test } from "bun:test";
import { CHANNEL } from "@closari/db";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import { installDerived } from "../../src/derived/install.ts";
import { ingestPage } from "../../src/ingest.ts";
import { isHalted } from "../../src/meta.ts";
import { reconcile, resyncFrom, rewind } from "../../src/reorg.ts";
import { dump, SCENARIO as S, scenarioLogs, scenarioReader, testCtx } from "../support/index.ts";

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
    await ingestPage(ix, { from: 1n, to: BigInt(Math.min(to, 20)), logs: upTo(1, 20) });
    if (to > 20) await ingestPage(ix, { from: 21n, to: BigInt(to), logs: upTo(21, to) });
    return { t, ix };
  }

  test("rewinding to block 21 gives the tables of an index that stopped at 20, and notifies reorg", async () => {
    const a = await indexed(S.lastBlock);
    const b20 = await indexed(20);
    const got: string[] = [];
    const sub = await a.t.sql.listen(CHANNEL, (p) => got.push(p));
    await rewind(a.ix, 21);
    expect(await dump(a.t.sql)).toEqual(await dump(b20.t.sql));
    await Bun.sleep(100);
    expect(got.map((p) => JSON.parse(p))).toContainEqual({ type: "reorg", fromBlock: 21 });
    await sub.unlisten();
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
    expect([...(await a.t.sql`select kind, final from settlements order by kind`)]).toEqual([
      { kind: 0, final: true },
      { kind: 1, final: true },
    ]);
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
    await resyncFrom(a.ix, 30);
    expect(await isHalted(a.t.sql)).toBe(false);
    const [r] = await a.t
      .sql`select resolved_at is not null as done from alerts where key = 'reorgBeyondWindow'`;
    expect(r?.done).toBe(true);
    expect(Number((await a.t.sql`select block from indexer_cursor`)[0]?.block)).toBe(29);
    expect(await reconcile(a.ix)).toBe("ok");
  });
});
