import { afterAll, describe, expect, test } from "bun:test";
import { proof, settlementOracleAbi } from "@closari/core";
import { setState } from "@closari/db";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import { encodeFunctionData, type Hex, keccak256, toHex } from "viem";
import { accumulatorUpdates, priceMessage } from "../../../../packages/core/test/proof-fixture.ts";
import { installDerived } from "../../src/derived/install.ts";
import { ingestPage } from "../../src/ingest.ts";
import { bundleJob } from "../../src/proofs/job.ts";
import { rewind } from "../../src/reorg.ts";
import { SCENARIO as S, scenarioLogs, scenarioReader, testCtx, txOf } from "../support/index.ts";

async function seeded(
  withTrace: boolean,
  edit?: (t: TestDb) => Promise<void>,
  prep?: (r: ReturnType<typeof scenarioReader>) => void,
) {
  const t = await freshDatabase();
  const reader = scenarioReader();
  if (!withTrace) reader.state.traces.delete(txOf(19));
  prep?.(reader);
  const ix = await testCtx(t, reader);
  installDerived(ix);
  await ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs: scenarioLogs() });
  await edit?.(t);
  await bundleJob.run(ix);
  return { t, ix };
}

describe.skipIf(noPg())("proof bundles (spec §6.6)", () => {
  const dbs: TestDb[] = [];
  afterAll(async () => {
    for (const t of dbs) await t.drop();
  });

  test("calldata for the close, a trace for the open: level 1, recompute matches every market", async () => {
    const { t, ix } = await seeded(true);
    dbs.push(t);
    const [row] =
      await t.sql`select level, verify_ok, recompute_ok, unavailable, bundle from proof_bundles`;
    expect([row?.level, row?.verify_ok, row?.recompute_ok, row?.unavailable]).toEqual([
      1,
      true,
      true,
      false,
    ]);
    const b = row?.bundle as {
      ticker: string;
      date: string;
      crossCheck: { diffBps: string | null };
      close: { submissions: { source: string; decoded: { publishTime: number } }[] };
      open: { submissions: { source: string }[] };
      markets: {
        kind: string;
        state: string;
        voidReason: string | null;
        recomputed: { matches: boolean };
      }[];
      verification: { level: number; ok: boolean; verifier: string };
    };
    expect([b.ticker, b.date]).toEqual(["NVDA", "2026-11-25"]);
    expect(b.crossCheck.diffBps).toBe("0");
    expect(b.verification.ok).toBe(true);
    expect(b.close.submissions.map((x) => x.source)).toEqual(["calldata"]);
    expect(b.close.submissions[0]?.decoded.publishTime).toBe(S.close);
    expect(b.open.submissions.map((x) => x.source)).toEqual(["trace"]);
    expect(b.markets.map((m) => [m.kind, m.state, m.voidReason, m.recomputed.matches])).toEqual([
      ["ABOVE", "RESOLVED", null, true],
      ["RANGE", "VOIDED", "TIE_ZONE", true],
      ["UPDOWN", "RESOLVED", null, true],
    ]);
    expect(b.verification.verifier).toBe("core-proof-1");
    expect(
      (await t.sql`select source from pyth_updates order by source`).map((r) => r.source),
    ).toEqual(["calldata", "trace"]);
    const subs =
      await t.sql`select update_source, update_fee_wei::text as fee from settlement_submissions order by kind`;
    expect(subs.map((r) => [r.update_source, r.fee])).toEqual([
      ["calldata", "1"],
      ["trace", "1"],
    ]);
    const before = (await t.sql`select built_at from proof_bundles`)[0]?.built_at;
    await bundleJob.run(ix);
    expect((await t.sql`select built_at from proof_bundles`)[0]?.built_at).toEqual(before);
  });

  test("a call through another contract with no trace: bytes unavailable, level 0, flagged", async () => {
    const { t } = await seeded(false);
    dbs.push(t);
    const [row] =
      await t.sql`select level, unavailable, recompute_ok, bundle->'open'->'submissions'->0->>'reason' as reason from proof_bundles`;
    expect([row?.level, row?.unavailable, row?.recompute_ok]).toEqual([0, true, true]);
    expect(
      (await t.sql`select verify_ok, bundle->'verification'->>'ok' as ok from proof_bundles`)[0],
    ).toEqual({ verify_ok: false, ok: "false" });
    expect(row?.reason).toContain("no trace");
  });

  test("a listing whose reads were unavailable gives an incomplete bundle with a reason, never zeros", async () => {
    const { t } = await seeded(true, async (db) => {
      await db.sql`update listings set reads_unavailable = true, pyth_id = null, cl_feed = null, created_ts = null, open_ts = null, close_ts = null`;
    });
    dbs.push(t);
    const [row] =
      await t.sql`select level, verify_ok, recompute_ok, unavailable, bundle from proof_bundles`;
    expect([row?.level, row?.verify_ok, row?.recompute_ok, row?.unavailable]).toEqual([
      0,
      false,
      null,
      true,
    ]);
    const b = row?.bundle as Record<string, unknown> & {
      reason: string;
      verification: { ok: boolean; notes: string[] };
    };
    expect(b.incomplete).toBe(true);
    expect(b.reason).toContain("unavailable");
    expect(b.verification.ok).toBe(false);
    expect("pythId" in b || "openTs" in b || "markets" in b).toBe(false);
    expect((await t.sql`select count(*)::int as n from pyth_updates`)[0]?.n).toBe(0);
  });

  test("an accumulator update from an unpinned emitter or guardian set has ok=false", async () => {
    // A signed accumulator update (throwaway guardian keys) for the close, sent to the oracle directly. The set index
    // is one no pinned file holds (the chain's set is pinned in Task 14), so the close stops at level 2 (the bundle takes the lower level of its two sides: the MockPyth open gives 1).
    const update = (
      await accumulatorUpdates({
        messages: [
          priceMessage({
            feedId: S.pythId,
            price: S.closePrice8,
            conf: S.conf8,
            expo: -8,
            publishTime: S.close,
            prevPublishTime: S.close - 1,
          }),
          priceMessage({
            feedId: keccak256(toHex("x")),
            price: 1n,
            conf: 1n,
            expo: -8,
            publishTime: S.close,
            prevPublishTime: S.close - 1,
          }),
        ],
        setIndex: 4_000_000,
      })
    )[0] as Hex;
    const { t } = await seeded(true, undefined, (r) => {
      r.state.txs.set(txOf(22), {
        from: S.keeper,
        to: S.c.oracle,
        input: encodeFunctionData({
          abi: settlementOracleAbi,
          functionName: "submitClose",
          args: [S.token, S.day, 3, [update], (1n << 64n) | 1n],
        }),
        value: 1n,
      });
    });
    dbs.push(t);
    const [row] =
      await t.sql`select level, verify_ok, bundle->'verification'->'checks'->>'close.guardianSet' as set_known, bundle->'close'->'submissions'->0->'decoded'->>'format' as format from proof_bundles`;
    // With the 4663 trust pinned, an update from an unpinned emitter or guardian set stops before or at the
    // guardian-set check: never verified, never a known set.
    expect([row?.level, row?.verify_ok, row?.format]).toEqual([1, false, "accumulator"]);
    expect(row?.set_known).not.toBe("true");
  });

  test("a rewind drops the bundle and archived updates above the fork; the job rebuilds them", async () => {
    const { t, ix } = await seeded(true);
    dbs.push(t);
    expect((await t.sql`select count(*)::int as n from proof_bundles`)[0]?.n).toBe(1);
    await rewind(ix, 22); // the close and everything after it
    expect((await t.sql`select count(*)::int as n from proof_bundles`)[0]?.n).toBe(0);
    expect((await t.sql`select source from pyth_updates`).map((r) => r.source)).toEqual(["trace"]);
    await ingestPage(ix, {
      from: 22n,
      to: BigInt(S.lastBlock),
      logs: scenarioLogs().filter((l) => Number(l.blockNumber) >= 22),
    });
    await bundleJob.run(ix);
    const [row] = await t.sql`select level, verify_ok, recompute_ok from proof_bundles`;
    expect([row?.level, row?.verify_ok, row?.recompute_ok]).toEqual([1, true, true]);
    expect(
      (await t.sql`select source from pyth_updates order by source`).map((r) => r.source),
    ).toEqual(["calldata", "trace"]);
  });

  test("a final close with no listing row is stored incomplete with a reason; 25 such days all clear", async () => {
    const { t, ix } = await seeded(true);
    dbs.push(t);
    await t.sql`insert into settlements (token, day_id, kind, tier, final, day_void)
      select token, day_id + 100 + g, 0, 3, true, 0 from settlements, generate_series(1, 25) g where kind = 0 and day_id = ${S.day}`;
    await bundleJob.run(ix);
    await bundleJob.run(ix);
    const rows =
      await t.sql`select recompute_ok, unavailable, bundle->>'reason' as reason from proof_bundles where day_id > ${S.day} order by day_id`;
    expect(rows.length).toBe(25);
    expect(
      rows.every(
        (r) =>
          r.recompute_ok === null &&
          r.unavailable === true &&
          String(r.reason).includes("DayListed"),
      ),
    ).toBe(true);
  });

  test("21 days failing on an RPC error back off and do not starve a later day", async () => {
    const { t, ix } = await seeded(true);
    dbs.push(t);
    const bad = txOf(22);
    const readTx = ix.reader.tx;
    ix.reader.tx = async (h) => {
      if (h === bad) throw new Error("rpc timeout");
      return readTx(h);
    };
    const clone = async (offset: number, txHex: string | null) => {
      await t.sql`insert into listings (block, block_hash, tx, log_index, ts, token, day_id, ref_price8, multiplier, pyth_id, cl_feed, created_ts, open_ts, close_ts, reads_unavailable, markets, skipped)
        select block, block_hash, tx, log_index + ${offset}, ts, token, day_id + ${offset}, ref_price8, multiplier, pyth_id, cl_feed, created_ts, open_ts, close_ts, reads_unavailable, '[]'::jsonb, skipped from listings where day_id = ${S.day}`;
      await t.sql`insert into settlement_finals (block, block_hash, tx, log_index, ts, token, day_id, kind, price8, day_void)
        select block, block_hash, tx, log_index + ${offset}, ts, token, day_id + ${offset}, kind, price8, day_void from settlement_finals where kind = 0 and day_id = ${S.day}`;
      await t.sql`insert into settlements (token, day_id, kind, tier, price8, conf8, publish_time, day_void, final, final_kind, final_block)
        select token, day_id + ${offset}, kind, tier, price8, conf8, publish_time, day_void, final, final_kind, final_block from settlements where kind = 0 and day_id = ${S.day}`;
      await t.sql`insert into settlement_submissions (block, block_hash, tx, log_index, ts, token, day_id, kind, tier, price8, conf8, publish_time, sender)
        select block, block_hash, case when ${txHex}::text is null then tx else decode(${txHex}::text, 'hex') end, log_index + ${offset}, ts, token, day_id + ${offset}, kind, tier, price8, conf8, publish_time, sender from settlement_submissions where kind = 0 and day_id = ${S.day}`;
    };
    for (let i = 1; i <= 21; i++) await clone(i, null);
    await clone(100, txOf(30).slice(2));
    for (let i = 0; i < 2; i++) await bundleJob.run(ix).catch(() => {});
    expect(
      (await t.sql`select count(*)::int as n from proof_bundles where day_id = ${S.day + 100}`)[0]
        ?.n,
    ).toBe(1);
    expect(
      (
        await t.sql`select count(*)::int as n from proof_bundles where day_id between ${S.day + 1} and ${S.day + 21}`
      )[0]?.n,
    ).toBe(0);
  });

  test("a bundle with unavailable bytes is retried after the retry age, once a trace is on offer", async () => {
    const { t, ix } = await seeded(false);
    dbs.push(t);
    expect((await t.sql`select unavailable from proof_bundles`)[0]?.unavailable).toBe(true);
    const trace = scenarioReader().state.traces.get(txOf(19));
    if (!trace) throw new Error("no trace in the scenario");
    (ix.reader as ReturnType<typeof scenarioReader>).state.traces.set(txOf(19), trace);
    await bundleJob.run(ix); // too young: nothing happens
    expect((await t.sql`select unavailable from proof_bundles`)[0]?.unavailable).toBe(true);
    await t.sql`update proof_bundles set built_at = now() - interval '10 minutes'`;
    await bundleJob.run(ix);
    const [row] = await t.sql`select level, verify_ok, unavailable from proof_bundles`;
    expect([row?.level, row?.verify_ok, row?.unavailable]).toEqual([1, true, false]);
  });

  test("an update fee that could not be read is read again by the retry", async () => {
    const t = await freshDatabase();
    dbs.push(t);
    const reader = scenarioReader();
    let fail = true;
    reader.updateFee = async (u) => {
      if (fail) throw new Error("rpc timeout");
      return BigInt(u.length);
    };
    const ix = await testCtx(t, reader);
    installDerived(ix);
    await ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs: scenarioLogs() });
    await bundleJob.run(ix);
    expect(
      (
        await t.sql`select count(*)::int as n from settlement_submissions where update_fee_wei is null`
      )[0]?.n,
    ).toBe(2);
    fail = false;
    await t.sql`update proof_bundles set built_at = now() - interval '10 minutes'`;
    await bundleJob.run(ix);
    expect(
      (await t.sql`select update_fee_wei::text as f from settlement_submissions order by kind`).map(
        (r) => r.f,
      ),
    ).toEqual(["1", "1"]);
  });

  test("a rewind above the close and below settleMarkets rebuilds the bundle with the markets back at TRADING", async () => {
    const { t, ix } = await seeded(true);
    dbs.push(t);
    await rewind(ix, 23);
    expect((await t.sql`select count(*)::int as n from proof_bundles`)[0]?.n).toBe(0);
    await bundleJob.run(ix);
    const [row] = await t.sql`select bundle, built_block from proof_bundles`;
    const b = row?.bundle as {
      markets: { state: string; recomputed: { matches: boolean | null } }[];
    };
    expect(b.markets.map((m) => [m.state, m.recomputed.matches])).toEqual([
      ["TRADING", null],
      ["TRADING", null],
      ["TRADING", null],
    ]);
    expect(Number(row?.built_block)).toBe(22);
    await ingestPage(ix, {
      from: 23n,
      to: BigInt(S.lastBlock),
      logs: scenarioLogs().filter((l) => Number(l.blockNumber) >= 23),
    });
    await bundleJob.run(ix);
    const [after] = await t.sql`select bundle from proof_bundles`;
    const a = after?.bundle as { markets: { state: string; recomputed: { matches: boolean } }[] };
    expect(a.markets.map((m) => [m.state, m.recomputed.matches])).toEqual([
      ["RESOLVED", true],
      ["VOIDED", true],
      ["RESOLVED", true],
    ]);
  });

  test("a day nobody priced stores null prices, not zeros", async () => {
    const { t } = await seeded(true, async (db) => {
      await db.sql`delete from settlement_submissions where kind = 0`;
      await db.sql`update settlements set tier = 0, price8 = null, conf8 = null, publish_time = null, day_void = 6 where kind = 0`;
    });
    dbs.push(t);
    const [row] =
      await t.sql`select bundle->'close'->'price8' as p, bundle->'close'->'conf8' as c, bundle->'close'->'submissions' as s, bundle->'close'->>'tier' as tier from proof_bundles`;
    expect([row?.p, row?.c, row?.s, row?.tier]).toEqual([null, null, [], "NONE"]);
  });

  test("voidNoOpen: a final open with no submissions and null prices verifies and recomputes", async () => {
    const { t } = await seeded(true, async (db) => {
      await db.sql`delete from settlement_submissions where kind = 1`;
      await db.sql`update settlements set tier = 0, price8 = null, conf8 = null, publish_time = null, day_void = 7 where kind = 1`;
      await db.sql`update markets set state = 2, winner = null, void_reason = 7, settle_price8 = null where slot = 3`;
    });
    dbs.push(t);
    const [row] =
      await t.sql`select verify_ok, recompute_ok, bundle->'open'->'price8' as p, bundle from proof_bundles`;
    const b = row?.bundle as {
      markets: { kind: string; recomputed: { matches: boolean; voidReason: string } }[];
      verification: { notes: string[] };
    };
    expect([row?.recompute_ok, row?.p]).toEqual([true, null]);
    expect(b.markets.find((m) => m.kind === "UPDOWN")?.recomputed).toMatchObject({
      matches: true,
      voidReason: "NO_OPEN",
    });
    expect(b.verification.notes.join(" ")).not.toContain("malformed");
  });

  test("retries of unavailable bytes widen with attempts and stop after seven days with one warn alert", async () => {
    const { t, ix } = await seeded(false);
    dbs.push(t);
    const trace = scenarioReader().state.traces.get(txOf(19));
    if (!trace) throw new Error("no trace in the scenario");
    (ix.reader as ReturnType<typeof scenarioReader>).state.traces.set(txOf(19), trace);
    const key = `indexer.bundleRetry:${S.token.toLowerCase()}:${S.day}`;
    const now = Math.floor(Date.now() / 1_000);
    const state = (v: unknown) => setState(t.sql, key, v);
    const age = (min: number) =>
      t.sql`update proof_bundles set built_at = now() - make_interval(mins => ${min})`;
    const unavailable = async () =>
      (await t.sql`select unavailable from proof_bundles`)[0]?.unavailable;
    await state({ n: 2, first: now - 60 });
    await age(10); // the third wait is 1,200 s
    await bundleJob.run(ix);
    expect(await unavailable()).toBe(true);
    await age(25);
    await bundleJob.run(ix);
    expect(await unavailable()).toBe(false);
    expect((await t.sql`select 1 from service_state where key = ${key}`).length).toBe(0);
    // Seven days of failing: a warn alert once, then no more attempts.
    await t.sql`update settlement_submissions set update_source = 'unavailable', update_data = null, decoded = null where kind = 1`;
    await t.sql`update proof_bundles set unavailable = true`;
    await state({ n: 9, first: now - 8 * 86_400 });
    await age(60 * 24);
    await bundleJob.run(ix);
    expect(await unavailable()).toBe(true);
    const alerts =
      await t.sql`select code, severity from alerts where code = 'proofBytesUnavailable'`;
    expect(alerts.map((a) => [a.code, a.severity])).toEqual([["proofBytesUnavailable", "warn"]]);
    await age(60 * 24);
    await bundleJob.run(ix);
    expect(await unavailable()).toBe(true);
    expect(
      (await t.sql`select value->>'gaveUp' as g from service_state where key = ${key}`)[0]?.g,
    ).toBe("true");
  });

  test("a rewind clears the retry state and alert of the bundle it deletes; the rebuilt bundle recovers", async () => {
    const { t, ix } = await seeded(false);
    dbs.push(t);
    const reader = ix.reader as ReturnType<typeof scenarioReader>;
    const trace = scenarioReader().state.traces.get(txOf(19));
    if (!trace) throw new Error("no trace in the scenario");
    const key = `indexer.bundleRetry:${S.token.toLowerCase()}:${S.day}`;
    const alertKey = `proofBytesUnavailable:${S.token}:${S.day}`;
    await setState(t.sql, key, {
      n: 9,
      first: Math.floor(Date.now() / 1_000) - 8 * 86_400,
      gaveUp: true,
    });
    await ix.alerts.raise("proofBytesUnavailable", alertKey, "warn", "gave up", {});
    await rewind(ix, 19);
    expect((await t.sql`select 1 from service_state where key = ${key}`).length).toBe(0);
    expect(
      (await t.sql`select resolved_at from alerts where key = ${alertKey}`)[0]?.resolved_at,
    ).not.toBeNull();
    await ingestPage(ix, {
      from: 19n,
      to: BigInt(S.lastBlock),
      logs: scenarioLogs().filter((l) => Number(l.blockNumber) >= 19),
    });
    await bundleJob.run(ix);
    expect((await t.sql`select unavailable from proof_bundles`)[0]?.unavailable).toBe(true);
    reader.state.traces.set(txOf(19), trace);
    await t.sql`update proof_bundles set built_at = now() - interval '7 hours'`;
    await bundleJob.run(ix);
    expect((await t.sql`select unavailable, verify_ok from proof_bundles`)[0]).toEqual({
      unavailable: false,
      verify_ok: true,
    });
  });

  test("any successful build, not only a retry, clears a stale gave-up state and its alert", async () => {
    const { t, ix } = await seeded(false);
    dbs.push(t);
    const trace = scenarioReader().state.traces.get(txOf(19));
    if (!trace) throw new Error("no trace in the scenario");
    const key = `indexer.bundleRetry:${S.token.toLowerCase()}:${S.day}`;
    const alertKey = `proofBytesUnavailable:${S.token}:${S.day}`;
    await setState(t.sql, key, { n: 9, first: 1, gaveUp: true });
    await ix.alerts.raise("proofBytesUnavailable", alertKey, "warn", "gave up", {});
    (ix.reader as ReturnType<typeof scenarioReader>).state.traces.set(txOf(19), trace);
    await t.sql`delete from proof_bundles`; // rebuilt by the due path
    await bundleJob.run(ix);
    expect((await t.sql`select unavailable from proof_bundles`)[0]?.unavailable).toBe(false);
    expect((await t.sql`select 1 from service_state where key = ${key}`).length).toBe(0);
    expect(
      (await t.sql`select resolved_at from alerts where key = ${alertKey}`)[0]?.resolved_at,
    ).not.toBeNull();
  });

  test("55 bundles waiting out long intervals do not crowd out one whose wait has passed", async () => {
    const { t, ix } = await seeded(false);
    dbs.push(t);
    const trace = scenarioReader().state.traces.get(txOf(19));
    if (!trace) throw new Error("no trace in the scenario");
    await t.sql`insert into proof_bundles (token, day_id, block, bundle, level, verify_ok, recompute_ok, unavailable, built_block, built_at)
      select token, day_id + g, block, bundle, level, verify_ok, recompute_ok, unavailable, built_block, now() - interval '2 hours' from proof_bundles, generate_series(1, 55) g`;
    await t.sql`insert into service_state (key, value, updated_at)
      select 'indexer.bundleRetry:0x' || encode(token, 'hex') || ':' || day_id, '{"n": 9, "first": 4102444800}'::jsonb, now() from proof_bundles where day_id > ${S.day}`;
    (ix.reader as ReturnType<typeof scenarioReader>).state.traces.set(txOf(19), trace);
    await t.sql`update proof_bundles set built_at = now() - interval '10 minutes' where day_id = ${S.day}`;
    await bundleJob.run(ix);
    expect(
      (await t.sql`select unavailable from proof_bundles where day_id = ${S.day}`)[0]?.unavailable,
    ).toBe(false);
  });
});

describe.skipIf(noPg())("bundles under changed trust", () => {
  test("a bundle verified under other pinned trust is verified again; an incomplete one is left alone", async () => {
    const { t, ix } = await seeded(true);
    try {
      const fp = proof.trustFingerprint();
      const trustOf = async () =>
        (await t.sql`select bundle->'verification'->>'trust' as tr from proof_bundles`)[0]?.tr;
      expect(await trustOf()).toBe(fp);
      await t.sql`update proof_bundles set bundle = jsonb_set(bundle, '{verification,trust}', '"old"')`;
      await t.sql`update proof_bundles set verify_ok = false`;
      await bundleJob.run(ix);
      expect(await trustOf()).toBe(fp);
      const [row] = await t.sql`select verify_ok from proof_bundles`;
      expect(row?.verify_ok).toBe(true);
      // Same trust: nothing is rebuilt.
      await t.sql`update proof_bundles set verify_ok = false`;
      await bundleJob.run(ix);
      expect((await t.sql`select verify_ok from proof_bundles`)[0]?.verify_ok).toBe(false);
    } finally {
      await t.drop();
    }
  });
});
