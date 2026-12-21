import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import type { IndexerCtx } from "../../src/context.ts";
import { installDerived } from "../../src/derived/install.ts";
import { poolTickJob } from "../../src/derived/pool.ts";
import { positionCheckJob } from "../../src/derived/positions-check.ts";
import { ingestPage } from "../../src/ingest.ts";
import {
  SCENARIO as S,
  scenarioExpiredLogs,
  scenarioLogs,
  scenarioReader,
  testCtx,
} from "../support/index.ts";

const b = (a: string) => Buffer.from(a.slice(2), "hex");
const name = (hex: string) =>
  ({
    [S.m0.slice(2).toLowerCase()]: "m0",
    [S.m2.slice(2).toLowerCase()]: "m2",
    [S.alice.slice(2).toLowerCase()]: "alice",
    [S.bob.slice(2).toLowerCase()]: "bob",
  })[hex] ?? hex;

describe.skipIf(noPg())("derived data from the scenario day", () => {
  let t: TestDb;
  let ix: IndexerCtx;
  const stub = scenarioReader();
  beforeAll(async () => {
    t = await freshDatabase();
    ix = await testCtx(t, stub);
    installDerived(ix);
    expect(ix.derive.map((d) => d.name)).toEqual(["actions", "pool", "refresh"]);
    await ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs: scenarioLogs() });
  });
  afterAll(async () => {
    await t?.drop();
  });

  test("positions: shares, fees and net paid per outcome; a claim never zeroes shares", async () => {
    const rows =
      await t.sql`select encode(market,'hex') as m, encode(owner,'hex') as o, outcome, shares::text as s, fees_paid::text as f, net_paid::text as n
      from positions order by m, o, outcome`;
    expect(rows.map((r) => [name(r.m), name(r.o), r.outcome, r.s, r.f, r.n])).toEqual([
      ["m0", "alice", 1, "15000000", "250000", "8250000"],
      ["m0", "bob", 0, "10000000", "100000", "4100000"],
      ["m2", "bob", 2, "5000000", "50000", "2050000"],
    ]);
  });

  test("P&L: paid, received, claimed, status and the result at final", async () => {
    const rows =
      await t.sql`select encode(market,'hex') as m, encode(account,'hex') as a, paid::text as p, received::text as r,
      claimed::text as c, claim_status as s, result_at_final::text as x from pnl order by m, a`;
    expect(rows.map((r) => [name(r.m), name(r.a), r.p, r.r, r.c, r.s, r.x])).toEqual([
      ["m0", "alice", "11200000", "2950000", "15000000", "paid", "6750000"],
      ["m0", "bob", "4100000", "0", "0", null, "-4100000"],
      ["m2", "bob", "2050000", "0", "0", "deferred", "-50000"],
    ]);
  });

  test("claims, market state, the queue request and builder accruals", async () => {
    expect(
      (await t.sql`select status, amount::text as a from claims order by status`).map((r) => [
        r.status,
        r.a,
      ]),
    ).toEqual([
      ["deferred", "2000000"],
      ["paid", "15000000"],
    ]);
    const [m0] =
      await t.sql`select state, winner, settle_price8::text as p, swept, swept_to_pool::text as s, fees_pulled::text as f
      from markets where address = ${b(S.m0)}`;
    expect(m0).toEqual({
      state: 1,
      winner: 1,
      p: "19000000000",
      swept: true,
      s: "1990000000",
      f: "350000",
    });
    const [m2] =
      await t.sql`select state, void_reason, void_prices_wad from markets where address = ${b(S.m2)}`;
    expect(m2).toEqual({
      state: 2,
      void_reason: 3,
      void_prices_wad: ["300000000000000000", "300000000000000000", "400000000000000000"],
    });
    const [w] =
      await t.sql`select id::text, shares::text, processed_assets::text as p, deferred, encode(receiver,'hex') as r,
      reads_unavailable as f from withdraw_requests`;
    expect(w).toEqual({
      id: "1",
      shares: "5000000000",
      p: "5100000000",
      deferred: true,
      r: S.receiver.slice(2).toLowerCase(),
      f: false,
    });
    const [ba] = await t.sql`select fees::text, amount::text, claimed from builder_accruals`;
    expect(ba).toEqual({ fees: "200000", amount: "10000", claimed: true });
  });

  test("settlements: the settled close with its round, settler and final kind", async () => {
    const rows = await t.sql`select kind, price8::text as p, round_id::text as r, answer::text as a,
        latest_round_id::text as l, encode(settler, 'hex') as s, final, final_kind, day_void from settlements`;
    expect([...rows]).toEqual([
      {
        kind: 0,
        p: "19000000000",
        r: S.closeRound.toString(),
        a: "19000000000",
        l: S.nextRound.toString(),
        s: S.keeper.slice(2).toLowerCase(),
        final: true,
        final_kind: "settled",
        day_void: 0,
      },
    ]);
  });

  test("assets and calendar days", async () => {
    expect([
      ...(await t.sql`select ticker, ticker_source, listed, tie_band_bps from assets`),
    ]).toEqual([{ ticker: "NVDA", ticker_source: "local", listed: true, tie_band_bps: 50 }]);
    expect([
      ...(await t.sql`select day_id, onchain, early_close, listed, skipped from calendar_days order by day_id`),
    ]).toEqual([
      { day_id: S.day, onchain: true, early_close: false, listed: true, skipped: [] },
      { day_id: S.day + 1, onchain: false, early_close: false, listed: false, skipped: [S.token] },
    ]);
  });

  test("settlement actions: one row per action, with the sender and gas from the receipt", async () => {
    const rows =
      await t.sql`select action, gas_used from settlement_actions order by block, log_index`;
    expect(rows.map((r) => r.action)).toEqual(["listDay", "settleClose", "settleMarkets"]);
    expect(rows.every((r) => Number(r.gas_used) === 100_000)).toBe(true);
  });

  test("a pool snapshot the RPC cannot serve is stored and flagged missing, not fatal", async () => {
    const rows =
      await t.sql`select read_block, missing, trigger from pool_snapshots order by read_block`;
    expect(rows.map((r) => Number(r.read_block))).toEqual([12, 13, 18, 25, 28, 29, 33]);
    expect(rows.every((r) => r.missing === true && r.trigger === "event")).toBe(true);
  });

  test("the position check reads shares() for unchecked rows, warns on a mismatch and marks them checked", async () => {
    stub.state.shares.set(`${S.m0}|${S.alice}|1`, 15_000_000n);
    stub.state.shares.set(`${S.m0}|${S.bob}|0`, 10_000_000n);
    stub.state.shares.set(`${S.m2}|${S.bob}|2`, 4_000_000n);
    await positionCheckJob.run(ix);
    const open =
      await t.sql`select key, severity from alerts where code = 'positionMismatch' and resolved_at is null`;
    expect(open.map((r) => [r.key, r.severity])).toEqual([
      [`positionMismatch:${S.m2}:${S.bob}:2`, "warn"],
    ]);
    const checked = await t.sql`select distinct checked_block from positions`;
    expect(checked.map((r) => Number(r.checked_block))).toEqual([S.lastBlock]);
    stub.state.shares.set(`${S.m2}|${S.bob}|2`, 5_000_000n);
    await t.sql`update positions set checked_block = null`;
    await positionCheckJob.run(ix);
    expect(
      (
        await t.sql`select count(*)::int as n from alerts where code = 'positionMismatch' and resolved_at is null`
      )[0]?.n,
    ).toBe(0);
  });

  test("the pool tick stores a snapshot at the indexed head", async () => {
    const v = 7n;
    stub.state.pool = {
      freeCash: v,
      reserved: v,
      navInstant: v,
      navDeposit: v,
      totalSupply: v,
      queuedShares: v,
      owedTotal: v,
      sumWorst: v,
      sumBest: v,
      tradedLive: v,
    };
    await poolTickJob.run(ix);
    const rows =
      await t.sql`select read_block, missing, free_cash::text as f from pool_snapshots where trigger = 'tick'`;
    expect(rows.map((r) => [Number(r.read_block), r.missing, r.f])).toEqual([
      [S.lastBlock, false, "7"],
    ]);
    stub.state.pool = null;
  });
});

describe.skipIf(noPg())("a withdrawal request whose WithdrawQueued row is flagged", () => {
  const gone = { available: false, owner: null, requestedAt: null, receiver: null, shares: null };
  const run = async (logs = scenarioLogs()) => {
    const t = await freshDatabase();
    const stub = scenarioReader();
    stub.state.requests.set(1n, gone);
    const ix = await testCtx(t, stub);
    installDerived(ix);
    await ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs });
    return t;
  };

  test("takes the receiver from the WithdrawDeferred just before its WithdrawProcessed", async () => {
    const t = await run();
    try {
      const [w] =
        await t.sql`select owner is not null as o, encode(receiver,'hex') as r, requested_at, deferred,
        reads_unavailable as f, processed_assets::text as p from withdraw_requests`;
      expect(w).toEqual({
        o: true,
        r: S.receiver.slice(2).toLowerCase(),
        requested_at: null,
        deferred: true,
        f: true,
        p: "5100000000",
      });
    } finally {
      await t.drop();
    }
  });

  test("paid out at once: no receiver to take, stored with a null receiver and not deferred", async () => {
    const deferred = scenarioLogs().findIndex(
      (l) => Number(l.blockNumber) === 28 && l.logIndex === 0,
    );
    const logs = scenarioLogs().filter((_, i) => i !== deferred);
    const t = await run(logs);
    try {
      const [w] =
        await t.sql`select receiver, requested_at, deferred, reads_unavailable as f, processed_assets::text as p
        from withdraw_requests`;
      expect(w).toEqual({
        receiver: null,
        requested_at: null,
        deferred: false,
        f: true,
        p: "5100000000",
      });
    } finally {
      await t.drop();
    }
  });

  test("an earlier WithdrawDeferred in the same transaction that is not adjacent (claimWithdrawal) does not count", async () => {
    // claimWithdrawal re-defers the same receiver and amount, then a payout succeeds (a USDG Transfer log between).
    const logs = scenarioLogs().map((l) =>
      Number(l.blockNumber) === 28 && l.logIndex === 1 ? { ...l, logIndex: 2 } : l,
    );
    const t = await run(logs);
    try {
      const [w] = await t.sql`select deferred, encode(receiver,'hex') as r from withdraw_requests`;
      expect(w).toEqual({ deferred: false, r: null }); // neither deferred nor its receiver taken
    } finally {
      await t.drop();
    }
  });
});

describe.skipIf(noPg())("an expired day", () => {
  test("voidExpired: final kind expired, no round, no price", async () => {
    const t = await freshDatabase();
    try {
      const ix = await testCtx(t, scenarioReader());
      installDerived(ix);
      await ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs: scenarioExpiredLogs() });
      const rows =
        await t.sql`select price8, round_id, settler, final, final_kind, day_void from settlements`;
      expect([...rows]).toEqual([
        {
          price8: null,
          round_id: null,
          settler: null,
          final: true,
          final_kind: "expired",
          day_void: 6,
        },
      ]);
      const acts = await t.sql`select action from settlement_actions order by block, log_index`;
      expect(acts.map((r) => r.action)).toEqual(["listDay", "voidExpired", "settleMarkets"]);
    } finally {
      await t.drop();
    }
  });
});
