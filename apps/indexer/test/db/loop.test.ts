import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import { type GetLogs, LogPager, type ReadClients } from "@closari/service";
import { getAddress, toEventSelector } from "viem";
import { aggregateDue } from "../../src/aggregate.ts";
import type { IndexerCtx } from "../../src/context.ts";
import { logFilters, marketFilter } from "../../src/events.ts";
import { buildIndexer } from "../../src/indexer.ts";
import { setHalted } from "../../src/meta.ts";
import {
  aggregateRefreshed,
  CONTRACTS,
  SCENARIO as S,
  scenarioLogs,
  scenarioReader,
  testCtx,
} from "../support/index.ts";

/** The context whose markets the pager asks for, as in openIndexer. */
let current: IndexerCtx | undefined;
/** A chain of `head` blocks holding the scenario's logs, served the way eth_getLogs filters them. */
const fakeChain = (head: bigint, span: bigint) => {
  const logs = scenarioLogs();
  const getLogs: GetLogs = async (q) => {
    const tops = new Set(q.events.map((e) => toEventSelector(e)));
    const addrs = q.address ? new Set(q.address.map((a) => getAddress(a))) : null;
    return logs.filter(
      (l) =>
        (l.blockNumber ?? 0n) >= q.fromBlock &&
        (l.blockNumber ?? 0n) <= q.toBlock &&
        tops.has(l.topics[0] as `0x${string}`) &&
        addrs !== null &&
        addrs.has(getAddress(l.address)),
    );
  };
  const rc = {
    client: { getBlockNumber: async () => head },
    chainId: 31337,
  } as unknown as ReadClients;
  const pager = new LogPager({
    getLogs,
    filters: logFilters(CONTRACTS),
    follow: (logs) => [marketFilter(CONTRACTS, current?.known.markets.keys() ?? [], logs)],
    initialSpan: span,
    maxSpan: span,
  });
  return { rc, pager };
};

describe.skipIf(noPg())("the main loop (spec §6.1)", () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.drop();
  });

  test("a tick pages from START_BLOCK to the head, resumes from the cursor, and refreshes price_1m once caught up", async () => {
    const { rc, pager } = fakeChain(BigInt(S.lastBlock), 7n);
    const ctx = await testCtx(t, scenarioReader());
    current = ctx;
    const ix = buildIndexer(ctx, pager, rc, t.sql, async () => {});
    const r = await ix.tick();
    expect([r.cursor, r.target, r.halted]).toEqual([
      BigInt(S.lastBlock),
      BigInt(S.lastBlock),
      false,
    ]);
    expect(r.pages).toBe(6); // 40 blocks at 7 per page
    expect(r.events).toBe(scenarioLogs().length - 1); // all but the unknown market's trade
    expect((await t.sql`select count(*)::int as n from trades`)[0]?.n).toBe(4);
    // The tick asked for the refresh and did not wait for it.
    expect(await aggregateDue(ctx.sql)).toBe(true);
    await aggregateRefreshed(ctx);
    expect((await t.sql`select count(*)::int as n from price_1m`)[0]?.n).toBeGreaterThan(0);
    const [h] = await t.sql`select value from service_state where key = 'indexer.heads'`;
    expect(((h?.value ?? {}) as { primary?: number }).primary).toBe(S.lastBlock);
    // Nothing new: no pages, the cursor stays.
    const again = await ix.tick();
    expect([again.pages, again.cursor]).toEqual([0, BigInt(S.lastBlock)]);
    // No AssetSet missing: the noAssets alert was not raised.
    expect((await t.sql`select count(*)::int as n from alerts where key = 'noAssets'`)[0]?.n).toBe(
      0,
    );
  });

  test("a halted indexer ingests nothing", async () => {
    const d = await freshDatabase();
    try {
      const { rc, pager } = fakeChain(BigInt(S.lastBlock), 100n);
      const ctx = await testCtx(d, scenarioReader());
      current = ctx;
      await setHalted(d.sql, { block: 5, reason: "test" });
      const r = await buildIndexer(ctx, pager, rc, d.sql, async () => {}).tick();
      expect([r.halted, r.pages]).toEqual([true, 0]);
      expect((await d.sql`select count(*)::int as n from config_events`)[0]?.n).toBe(0);
    } finally {
      await d.drop();
    }
  });

  test("a page that fails leaves the cursor where it was and the next tick retries it", async () => {
    const d = await freshDatabase();
    try {
      const { rc, pager } = fakeChain(BigInt(S.lastBlock), 100n);
      const stub = scenarioReader();
      const dayInfo = stub.dayInfo;
      let fail = true;
      stub.dayInfo = async (...a) => {
        if (fail) throw new Error("rpc down");
        return dayInfo(...a);
      };
      const ctx = await testCtx(d, stub);
      current = ctx;
      const ix = buildIndexer(ctx, pager, rc, d.sql, async () => {});
      await expect(ix.tick()).rejects.toThrow(/rpc down/);
      expect((await d.sql`select count(*)::int as n from config_events`)[0]?.n).toBe(0);
      expect((await d.sql`select count(*)::int as n from indexer_cursor`)[0]?.n).toBe(0);
      fail = false;
      const r = await ix.tick();
      expect(r.cursor).toBe(BigInt(S.lastBlock));
      expect((await d.sql`select count(*)::int as n from trades`)[0]?.n).toBe(4);
    } finally {
      await d.drop();
    }
  });
});
