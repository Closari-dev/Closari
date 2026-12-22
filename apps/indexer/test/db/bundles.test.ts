import { afterAll, describe, expect, setSystemTime, test } from "bun:test";
import { iLMSRMarketAbi, proof, settlement, settlementOracleAbi } from "@closari/core";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import type { Address, Log } from "viem";
import type { IndexerCtx } from "../../src/context.ts";
import { installDerived } from "../../src/derived/install.ts";
import { ingestPage } from "../../src/ingest.ts";
import { monitorJobs } from "../../src/monitor/monitor.ts";
import {
  bundleJob,
  REQUEUE_SQL,
  SHORT_REBUILD_CAP,
  shortRetryDelayS,
} from "../../src/proofs/job.ts";
import { rewind } from "../../src/reorg.ts";
import {
  fakeLog,
  SCENARIO as S,
  scenarioEvidence,
  scenarioExpiredLogs,
  scenarioLogs,
  scenarioReader,
  testCtx,
} from "../support/index.ts";

async function seeded(
  o: {
    archive?: boolean;
    logs?: Log[];
    edit?: (t: TestDb) => Promise<void>;
    evidence?: ReturnType<typeof scenarioEvidence>;
  } = {},
) {
  const t = await freshDatabase();
  const evidence = o.evidence ?? scenarioEvidence(o.archive ?? false);
  const ix = await testCtx(t, scenarioReader(), { evidence, archive: o.archive ?? false });
  installDerived(ix);
  await ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs: o.logs ?? scenarioLogs() });
  await o.edit?.(t);
  await bundleJob.run(ix);
  return { t, ix, evidence };
}

/** The scenario day voided CORP_ACTION by settleClose: the price is stored, every market voids CORP_ACTION. */
function corpActionLogs(): Log[] {
  const E18 = 10n ** 18n;
  const markets: [Address, number][] = [
    [S.m0, 2],
    [S.m2, 3],
    [S.m3, 2],
  ];
  return scenarioLogs().flatMap((l) => {
    const b = Number(l.blockNumber);
    const li = l.logIndex ?? 0;
    const where = { address: S.c.oracle, block: 22, logIndex: li };
    if (b === 22)
      return [
        li === 0
          ? fakeLog(
              settlementOracleAbi,
              "CloseSettled",
              {
                token: S.token,
                dayId: S.day,
                roundId: S.closeRound,
                answer: S.closePrice8,
                updatedAt: BigInt(S.close - 30),
                latestRoundId: S.nextRound,
                dayVoid: 4,
              },
              where,
            )
          : fakeLog(
              settlementOracleAbi,
              "DayFinal",
              { token: S.token, dayId: S.day, price8: S.closePrice8, dayVoid: 4 },
              where,
            ),
      ];
    const mk = markets[li];
    if (b === 23 && mk)
      return [
        fakeLog(
          iLMSRMarketAbi,
          "Voided",
          { reason: 4, voidPricesWad: Array.from({ length: mk[1] }, () => E18 / BigInt(mk[1])) },
          { address: mk[0], block: 23, logIndex: li },
        ),
      ];
    return [l];
  });
}

const monitorAlerts = async (ix: IndexerCtx) => {
  const [cheap] = monitorJobs({
    pool: async () => {
      throw new Error("not used");
    },
    markets: async () => [],
  });
  await cheap?.run(ix);
};
const proofAlerts = async (t: TestDb) =>
  (
    await t.sql`select key, severity from alerts where source = 'monitor' and resolved_at is null
      and (key like 'proof%' or key like 'recompute%')`
  )
    .map((r) => `${r.key}:${r.severity}`)
    .sort();

const stored = async (t: TestDb) =>
  (await t.sql`select level, verify_ok, recompute_ok, rpc, bundle from proof_bundles`)[0] as {
    level: number;
    verify_ok: boolean;
    recompute_ok: boolean | null;
    rpc: string;
    bundle: proof.Bundle & { incomplete?: true; reason?: string };
  };
const builtAt = async (t: TestDb) =>
  String((await t.sql`select built_at::text as b from proof_bundles`)[0]?.b);
/** The days with a stored rebuild count. */
const shortStates = async (t: TestDb) =>
  (
    await t.sql`select count(*)::int as n from service_state where key like 'indexer.proofShort:%'`
  )[0]?.n;

describe.skipIf(noPg())("Chainlink round evidence bundles (spec §11.4, §11.5)", () => {
  const dbs: TestDb[] = [];
  afterAll(async () => {
    for (const t of dbs) await t.drop();
  });

  test("a settled day: round evidence, guards, tie zones; level 2 from current state; every market recomputes", async () => {
    const { t } = await seeded();
    dbs.push(t);
    const row = await stored(t);
    expect([row.level, row.verify_ok, row.recompute_ok, row.rpc]).toEqual([
      2,
      true,
      true,
      "current",
    ]);
    const b = row.bundle;
    expect([b.ticker, b.date, b.clFeed, b.tieBandBps, b.closeTs, b.refRoundId]).toEqual([
      "NVDA",
      "2026-11-25",
      S.clFeed,
      50,
      S.close,
      S.refRound.toString(),
    ]);
    expect(b.close).toMatchObject({
      final: true,
      dayVoid: "NONE",
      price8: S.closePrice8.toString(),
      finalKind: "settled",
      settler: S.keeper,
      latestRoundIdAtSettle: S.nextRound.toString(),
      round: {
        roundId: S.closeRound.toString(),
        phase: 1,
        answer: S.closePrice8.toString(),
        startedAt: S.close - 42,
        updatedAt: S.close - 30,
        ageAtBellSec: 30,
      },
      after: { kind: "next", roundId: S.nextRound.toString(), updatedAt: S.close + 120 },
      guards: {
        corpAction: false,
        oraclePaused: false,
        answerOk: true,
        ageSec: 30,
        staleMaxSec: 87_300,
        jumpRatio: "1.0099",
        refPrice8: "18812000000",
      },
    });
    expect(b.markets.map((m) => [m.kind, m.state, m.voidReason, m.recomputed?.matches])).toEqual([
      ["ABOVE", "RESOLVED", null, true],
      ["RANGE", "VOIDED", "TIE_ZONE", true],
      ["ABOVE", "RESOLVED", null, true],
    ]);
    expect(b.markets[1]?.tieZones8).toEqual(
      [18_500_000_000n, 19_000_000_000n].map(
        (e) => settlement.tieZoneBounds(e, 50).map(String) as [string, string],
      ),
    );
    expect(b.verification?.checks["chain.round"]).toBe(true);
    const rounds =
      await t.sql`select role, round_id::text as r, block from close_rounds order by role`;
    expect(rounds.map((x) => [x.role, x.r, Number(x.block)])).toEqual([
      ["close", S.closeRound.toString(), 22],
      ["latest", S.nextRound.toString(), 22],
      ["next", S.nextRound.toString(), 22],
    ]);
  });

  test("with an archive RPC the token state is read at the settlement block: level 3", async () => {
    const { t, evidence } = await seeded({ archive: true });
    dbs.push(t);
    const row = await stored(t);
    expect([row.level, row.verify_ok, row.rpc]).toEqual([3, true, "archive"]);
    expect(evidence.state.calls).toContain(`token:${S.token}:22`);
  });

  test("offline, the stored bundle verifies at level 1", async () => {
    const { t } = await seeded();
    dbs.push(t);
    const v = await proof.verifyBundle((await stored(t)).bundle);
    expect([v.level, v.ok, v.recomputeOk, v.rpc]).toEqual([1, true, true, "none"]);
  });

  test("an expired day: no round, final kind expired, level 1, every market recomputes as NO_PRICE", async () => {
    const { t, ix } = await seeded({ logs: scenarioExpiredLogs() });
    dbs.push(t);
    const row = await stored(t);
    expect([row.level, row.verify_ok, row.recompute_ok]).toEqual([1, true, true]);
    expect(row.bundle.close).toMatchObject({
      finalKind: "expired",
      dayVoid: "NO_PRICE",
      price8: "0",
      round: null,
      after: null,
      guards: null,
      settler: null,
    });
    expect(row.bundle.markets.every((m) => m.voidReason === "NO_PRICE")).toBe(true);
    expect((await t.sql`select count(*)::int as n from close_rounds`)[0]?.n).toBe(0);
    // It is built from the database alone, so building it again gives the same result: never queued, whatever it says.
    await t.sql`update proof_bundles set verify_ok = false, built_at = now() - interval '7 hours'`;
    await bundleJob.run(ix);
    expect((await stored(t)).verify_ok).toBe(false);
  });

  test("a listing whose reads were unavailable gives an incomplete bundle with a reason, never zeros", async () => {
    const { t } = await seeded({
      edit: async (db) => {
        await db.sql`update listings set reads_unavailable = true, cl_feed = null, tie_band_bps = null,
          created_ts = null, open_ts = null, close_ts = null`;
      },
    });
    dbs.push(t);
    const row = await stored(t);
    expect([row.level, row.verify_ok, row.recompute_ok, row.rpc]).toEqual([0, false, null, "none"]);
    expect(row.bundle.incomplete).toBe(true);
    expect(row.bundle.reason).toContain("unavailable");
    expect("clFeed" in row.bundle || "markets" in row.bundle).toBe(false);
    expect((await t.sql`select count(*)::int as n from close_rounds`)[0]?.n).toBe(0);
  });

  test("a final close with no listing row is stored incomplete with a reason; 25 such days all clear", async () => {
    const { t, ix } = await seeded();
    dbs.push(t);
    await t.sql`insert into settlements (token, day_id, kind, final, day_void)
      select token, day_id + 100 + g, 0, true, 0 from settlements, generate_series(1, 25) g
      where kind = 0 and day_id = ${S.day}`;
    await bundleJob.run(ix);
    await bundleJob.run(ix);
    const rows =
      await t.sql`select recompute_ok, rpc, bundle->>'reason' as reason from proof_bundles
      where day_id > ${S.day} order by day_id`;
    expect(rows.length).toBe(25);
    expect(
      rows.every(
        (r) =>
          r.recompute_ok === null && r.rpc === "none" && String(r.reason).includes("DayListed"),
      ),
    ).toBe(true);
  });

  test("21 days whose feed reads fail back off and do not starve a later day", async () => {
    const bad = (1n << 64n) | 99n;
    const evidence = scenarioEvidence();
    evidence.state.fail.add(bad);
    const { t, ix } = await seeded({ evidence });
    dbs.push(t);
    const clone = async (offset: number, roundId: bigint) => {
      await t.sql`insert into listings (block, block_hash, tx, log_index, ts, token, day_id, ref_price8, multiplier,
          tie_band_bps, ref_round_id, cl_feed, created_ts, open_ts, close_ts, reads_unavailable, markets, skipped)
        select block, block_hash, tx, log_index + ${offset}, ts, token, day_id + ${offset}, ref_price8, multiplier,
          tie_band_bps, ref_round_id, cl_feed, created_ts, open_ts, close_ts, reads_unavailable, '[]'::jsonb, skipped
        from listings where day_id = ${S.day}`;
      await t.sql`insert into settlement_finals (block, block_hash, tx, log_index, ts, token, day_id, kind, price8, day_void)
        select block, block_hash, tx, log_index + ${offset}, ts, token, day_id + ${offset}, kind, price8, day_void
        from settlement_finals where day_id = ${S.day}`;
      await t.sql`insert into close_settlements (block, block_hash, tx, log_index, ts, token, day_id, round_id, answer,
          updated_at, latest_round_id, day_void, sender)
        select block, block_hash, tx, log_index + ${offset}, ts, token, day_id + ${offset}, ${roundId.toString()}::numeric,
          answer, updated_at, ${roundId.toString()}::numeric, day_void, sender
        from close_settlements where day_id = ${S.day}`;
      await t.sql`insert into settlements (token, day_id, kind, price8, round_id, answer, updated_at, latest_round_id,
          settler, day_void, final, final_kind, final_tx, final_block)
        select token, day_id + ${offset}, kind, price8, ${roundId.toString()}::numeric, answer, updated_at,
          ${roundId.toString()}::numeric, settler, day_void, final, final_kind, final_tx, final_block
        from settlements where day_id = ${S.day}`;
    };
    for (let i = 1; i <= 21; i++) await clone(i, bad);
    await clone(100, S.closeRound);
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

  test("a rewind drops the bundle and evidence rounds of the day; the job rebuilds them", async () => {
    const { t, ix } = await seeded();
    dbs.push(t);
    await rewind(ix, 22); // the close and everything after it
    expect((await t.sql`select count(*)::int as n from proof_bundles`)[0]?.n).toBe(0);
    expect((await t.sql`select count(*)::int as n from close_rounds`)[0]?.n).toBe(0);
    await ingestPage(ix, {
      from: 22n,
      to: BigInt(S.lastBlock),
      logs: scenarioLogs().filter((l) => Number(l.blockNumber) >= 22),
    });
    await bundleJob.run(ix);
    const row = await stored(t);
    expect([row.level, row.verify_ok, row.recompute_ok]).toEqual([2, true, true]);
    expect((await t.sql`select count(*)::int as n from close_rounds`)[0]?.n).toBe(3);
  });

  test("a rewind above the close and below settleMarkets rebuilds the bundle with the markets back at TRADING", async () => {
    const { t, ix } = await seeded();
    dbs.push(t);
    await rewind(ix, 23);
    expect((await t.sql`select count(*)::int as n from proof_bundles`)[0]?.n).toBe(0);
    await bundleJob.run(ix);
    const [row] = await t.sql`select bundle, built_block from proof_bundles`;
    const b = row?.bundle as proof.Bundle;
    expect(b.markets.map((m) => [m.state, m.recomputed?.matches ?? null])).toEqual([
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
    const after = (await stored(t)).bundle;
    expect(after.markets.map((m) => [m.state, m.recomputed?.matches])).toEqual([
      ["RESOLVED", true],
      ["VOIDED", true],
      ["RESOLVED", true],
    ]);
  });

  test("a bundle verified by another verifier version is verified again; an incomplete one is left alone", async () => {
    const { t, ix } = await seeded();
    dbs.push(t);
    const verifierOf = async () =>
      (await t.sql`select bundle->'verification'->>'verifier' as v from proof_bundles`)[0]?.v;
    expect(await verifierOf()).toBe(proof.VERIFIER_VERSION);
    await t.sql`update proof_bundles set bundle = jsonb_set(bundle, '{verification,verifier}', '"core-proof-1"'),
      verify_ok = false`;
    await bundleJob.run(ix);
    expect(await verifierOf()).toBe(proof.VERIFIER_VERSION);
    expect((await t.sql`select verify_ok from proof_bundles`)[0]?.verify_ok).toBe(true);
    const old = async () => {
      await t.sql`update proof_bundles set built_at = now() - interval '7 hours'`;
      return builtAt(t);
    };
    // Same verifier and nothing wrong with it: not rebuilt.
    let was = await old();
    await bundleJob.run(ix);
    expect(await builtAt(t)).toBe(was);
    // Incomplete: the reads it lacks are the listing's, so a rebuild would store the same.
    await t.sql`update listings set reads_unavailable = true`;
    await t.sql`delete from proof_bundles`;
    await bundleJob.run(ix);
    expect((await stored(t)).bundle.incomplete).toBe(true);
    was = await old();
    await bundleJob.run(ix);
    expect(await builtAt(t)).toBe(was);
  });

  test("a round the node does not know yet: the failed record is built again and ends verified, with no open alert", async () => {
    // A node behind the one the settlement was read from answers zeros for the close round, as OCR does.
    const evidence = scenarioEvidence();
    const key = `${S.clFeed.toLowerCase()}|${S.closeRound}`;
    const round = evidence.state.rounds.get(key) as proof.RoundData;
    evidence.state.rounds.delete(key);
    const { t, ix } = await seeded({ evidence });
    dbs.push(t);
    expect([(await stored(t)).level, (await stored(t)).verify_ok]).toEqual([0, false]);
    await monitorAlerts(ix);
    expect(await proofAlerts(t)).toEqual([`proofUnverifiable:${S.token}:${S.day}:warn`]);
    // The node knows the round now. Within the delay nothing is rebuilt; after it the record passes.
    evidence.state.rounds.set(key, round);
    await bundleJob.run(ix);
    expect((await stored(t)).verify_ok).toBe(false);
    await t.sql`update proof_bundles set built_at = now() - interval '6 minutes'`;
    await bundleJob.run(ix);
    const row = await stored(t);
    expect([row.level, row.verify_ok, row.recompute_ok]).toEqual([2, true, true]);
    expect((await t.sql`select count(*)::int as n from close_rounds`)[0]?.n).toBe(3);
    await monitorAlerts(ix);
    expect(
      await t.sql`select key from alerts where resolved_at is null and (key like 'proof%' or key like 'recompute%')`,
    ).toHaveLength(0);
    expect(await shortStates(t)).toBe(0);
  });

  test("a real mismatch is built again at most 8 times, then left with its alerts open", async () => {
    const { t, ix } = await seeded({
      edit: async (db) => {
        await db.sql`update markets set settle_price8 = settle_price8 + 1 where slot = 0`;
      },
    });
    dbs.push(t);
    const mismatch = [
      `proofUnverifiable:${S.token}:${S.day}:warn`,
      `recompute:${S.token}:${S.day}:critical`,
    ];
    await monitorAlerts(ix);
    expect(await proofAlerts(t)).toEqual(mismatch);
    let rebuilds = 0;
    for (let i = 0; i < SHORT_REBUILD_CAP + 3; i++) {
      await t.sql`update proof_bundles set built_at = now() - interval '7 hours'`;
      const was = await builtAt(t);
      await bundleJob.run(ix);
      if ((await builtAt(t)) !== was) rebuilds += 1;
    }
    expect(rebuilds).toBe(SHORT_REBUILD_CAP);
    const row = await stored(t);
    expect([row.verify_ok, row.recompute_ok]).toEqual([false, false]);
    await monitorAlerts(ix);
    expect(await proofAlerts(t)).toEqual(mismatch);
    const stuck =
      await t.sql`select key, severity, msg from alerts where code = 'proofLevelStuck' and resolved_at is null`;
    expect(stuck.map((a) => [a.key, a.severity])).toEqual([
      [`proofLevelStuck:${S.token}:${S.day}`, "warn"],
    ]);
    expect(String(stuck[0]?.msg)).toContain("fails a check");
  });

  test("a day whose build keeps failing raises proofBuildFailing at its third failure in a row, until it builds", async () => {
    const evidence = scenarioEvidence();
    const { t, ix } = await seeded({ evidence });
    dbs.push(t);
    const alert = async () =>
      (
        await t.sql`select key, severity, source, detail from alerts
          where code = 'proofBuildFailing' and resolved_at is null`
      )[0];
    let clock = Date.now();
    /** Ten-second ticks for `seconds`; per failed tick, whether the alert was open after it. */
    const ticks = async (seconds: number, ctx: IndexerCtx) => {
      const openAfter: boolean[] = [];
      let inARow = 0;
      let longest = 0;
      for (let s = 0; s < seconds; s += 10) {
        clock += 10_000;
        setSystemTime(new Date(clock));
        const failed = await bundleJob.run(ctx).then(
          () => false,
          () => true,
        );
        inARow = failed ? inARow + 1 : 0;
        longest = Math.max(longest, inARow);
        if (failed) openAfter.push((await alert()) !== undefined);
      }
      return { openAfter, longest };
    };
    try {
      await t.sql`delete from proof_bundles`;
      evidence.state.fail.add(S.closeRound);
      const hour = await ticks(3_600, ix);
      // 0 s, 30 s, 90 s, 210 s, ...: the day is in backoff on the tick after each failure, and that tick passes. So the
      // loop never counts two failures in a row (jobFailed:bundles stays silent), and the day's own count alerts.
      expect(hour.longest).toBe(1);
      expect(hour.openAfter).toEqual([false, false, true, true, true, true, true, true]);
      expect(await alert()).toMatchObject({
        key: `proofBuildFailing:${S.token}:${S.day}`,
        severity: "warn",
        source: "indexer",
        detail: { token: S.token, dayId: S.day, failures: 8, error: "Error" },
      });
      evidence.state.fail.clear();
      await ticks(900, ix);
      expect((await stored(t)).level).toBe(2);
      expect(await alert()).toBeUndefined();
      // The count is in memory and the alert is stored: a restart between them leaves nothing open once the day builds.
      await t.sql`delete from proof_bundles`;
      evidence.state.fail.add(S.closeRound);
      await ticks(120, ix);
      expect((await alert())?.detail).toMatchObject({ failures: 3 });
      evidence.state.fail.clear();
      await ticks(10, await testCtx(t, scenarioReader(), { evidence }));
      expect((await stored(t)).level).toBe(2);
      expect(await alert()).toBeUndefined();
    } finally {
      setSystemTime();
    }
  });

  test("proofBuildFailing resolves when its day is no longer due: a restart without the archive RPC", async () => {
    const { t } = await seeded();
    dbs.push(t);
    const open = () =>
      t.sql`select key from alerts where code = 'proofBuildFailing' and resolved_at is null`;
    await t.sql`update proof_bundles set built_at = now() - interval '1 day'`;
    const evidence = scenarioEvidence(true);
    evidence.state.fail.add(S.closeRound);
    const archive = await testCtx(t, scenarioReader(), { evidence, archive: true });
    let clock = Date.now();
    try {
      for (let s = 0; s <= 90; s += 10) {
        setSystemTime(new Date(clock + s * 1_000));
        await bundleJob.run(archive).catch(() => {});
      }
      expect(await open()).toHaveLength(1); // level 2 falls short of the archive's 3, and its rebuild fails
      clock += 100_000;
      setSystemTime(new Date(clock));
      await bundleJob.run(await testCtx(t, scenarioReader(), { evidence }));
      expect((await stored(t)).level).toBe(2);
      expect(await open()).toHaveLength(0);
    } finally {
      setSystemTime();
    }
  });

  test("an RPC read that fails while verifying stops at level 1: a level shortfall, never the critical recompute alert", async () => {
    const evidence = scenarioEvidence();
    evidence.latestRoundData = async () => {
      throw new Error("HTTP request failed: 429");
    };
    const { t, ix } = await seeded({ evidence });
    dbs.push(t);
    const row = await stored(t);
    expect([row.level, row.verify_ok, row.recompute_ok, row.rpc]).toEqual([
      1,
      true,
      true,
      "current",
    ]);
    expect(row.bundle.verification?.notes.join(" ")).toContain("could not be read");
    expect(row.bundle.markets.map((m) => m.settlePrice8)).toEqual([
      S.closePrice8.toString(),
      null,
      S.closePrice8.toString(),
    ]);
    await monitorAlerts(ix);
    expect(await proofAlerts(t)).toEqual([`proofLevel:${S.token}:${S.day}:warn`]);
    expect(
      (await t.sql`select count(*)::int as n from proof_bundles where not recompute_ok`)[0]?.n,
    ).toBe(0);
  });

  test("a market settle price that differs from the close is a real mismatch: the critical alert", async () => {
    const { t, ix } = await seeded({
      edit: async (db) => {
        await db.sql`update markets set settle_price8 = settle_price8 + 1 where slot = 0`;
      },
    });
    dbs.push(t);
    const row = await stored(t);
    expect([row.level, row.verify_ok, row.recompute_ok]).toEqual([0, false, false]);
    expect(row.bundle.verification?.checks["markets.settlePrice"]).toBe(false);
    await monitorAlerts(ix);
    expect(await proofAlerts(t)).toEqual([
      `proofUnverifiable:${S.token}:${S.day}:warn`,
      `recompute:${S.token}:${S.day}:critical`,
    ]);
  });

  test("a corporate-action day: the pause flag is unverified (null) in the stored bundle, at every level", async () => {
    const { t } = await seeded({ logs: corpActionLogs() });
    dbs.push(t);
    const row = await stored(t);
    expect([row.level, row.verify_ok, row.recompute_ok]).toEqual([2, true, true]);
    expect(row.bundle.close).toMatchObject({
      dayVoid: "CORP_ACTION",
      price8: S.closePrice8.toString(),
      guards: { corpAction: true, oraclePaused: null },
    });
    expect(row.bundle.markets.every((m) => m.voidReason === "CORP_ACTION")).toBe(true);
    expect(row.bundle.verification?.notes.join(" ")).toContain("oraclePaused was not checked");
    // Level 3 recomputes the corporate action from the token's state and still leaves the pause unread.
    const evidence = scenarioEvidence(true);
    evidence.state.tokens.set(S.token, {
      uiMultiplier: 2n * 10n ** 18n,
      newUIMultiplier: 2n * 10n ** 18n,
      effectiveAt: 0n,
      oraclePaused: true,
    });
    const a = await seeded({ logs: corpActionLogs(), archive: true, evidence });
    dbs.push(a.t);
    const r3 = await stored(a.t);
    expect([r3.level, r3.verify_ok, r3.recompute_ok, r3.rpc]).toEqual([3, true, true, "archive"]);
    expect(r3.bundle.close.guards).toMatchObject({ corpAction: true, oraclePaused: null });
  });

  test("with an archive RPC, token state that contradicts the day's void is a recompute mismatch", async () => {
    const evidence = scenarioEvidence(true);
    evidence.state.tokens.set(S.token, {
      uiMultiplier: 2n * 10n ** 18n,
      newUIMultiplier: 2n * 10n ** 18n,
      effectiveAt: 0n,
      oraclePaused: false,
    });
    const { t } = await seeded({ archive: true, evidence });
    dbs.push(t);
    const row = await stored(t);
    expect([row.level, row.verify_ok, row.recompute_ok]).toEqual([2, false, false]);
    expect(row.bundle.verification?.checks["archive.token"]).toBe(false);
  });

  test("a bundle left below the expected level is built again after a backoff: level 3 then catches a wrong pause guard", async () => {
    // The token was paused at the settlement block, yet the day settled with no void: a guard the chain got wrong.
    const evidence = scenarioEvidence(true);
    evidence.state.tokens.set(S.token, {
      uiMultiplier: 10n ** 18n,
      newUIMultiplier: 10n ** 18n,
      effectiveAt: 0n,
      oraclePaused: true,
    });
    const latest = evidence.latestRoundData;
    evidence.latestRoundData = async () => {
      throw new Error("HTTP request failed: 429");
    };
    const { t, ix } = await seeded({ archive: true, evidence });
    dbs.push(t);
    expect([(await stored(t)).level, (await stored(t)).recompute_ok]).toEqual([1, true]);
    await monitorAlerts(ix);
    expect(await proofAlerts(t)).toEqual([`proofLevel:${S.token}:${S.day}:warn`]);
    // The RPC recovers; within the backoff nothing is rebuilt.
    evidence.latestRoundData = latest;
    await bundleJob.run(ix);
    expect((await stored(t)).level).toBe(1);
    await t.sql`update proof_bundles set built_at = now() - interval '6 minutes'`;
    await bundleJob.run(ix);
    const row = await stored(t);
    expect([row.level, row.verify_ok, row.recompute_ok, row.rpc]).toEqual([
      2,
      false,
      false,
      "archive",
    ]);
    expect(row.bundle.verification?.checks["archive.token"]).toBe(false);
    await monitorAlerts(ix);
    expect(await proofAlerts(t)).toEqual([
      `proofUnverifiable:${S.token}:${S.day}:warn`,
      `recompute:${S.token}:${S.day}:critical`,
    ]);
  });

  test("a shortfall that only same-block notes explain is never queued again", async () => {
    // The token's pause flag changed inside the settlement block: one block earlier it agrees with the record, so the
    // level-3 token check stays unset with a note. Chain history decides that; a rebuild cannot reach level 3.
    const evidence = scenarioEvidence(true);
    let finalBlock = -1n;
    evidence.tokenState = async (_token, block) => ({
      uiMultiplier: 10n ** 18n,
      newUIMultiplier: 10n ** 18n,
      effectiveAt: 0n,
      oraclePaused: block !== undefined && block >= finalBlock,
    });
    const { t, ix } = await seeded({
      archive: true,
      evidence,
      edit: async (db) => {
        const [r] = await db.sql`select final_block::text as b from settlements`;
        finalBlock = BigInt(r?.b as string);
      },
    });
    dbs.push(t);
    const row = await stored(t);
    expect([row.level, row.verify_ok, row.recompute_ok, row.rpc]).toEqual([
      2,
      true,
      true,
      "archive",
    ]);
    expect(row.bundle.verification?.checks["archive.token"]).toBeUndefined();
    expect(row.bundle.verification?.notes.join(" ")).toContain(
      "changed within the settlement block",
    );
    await t.sql`update proof_bundles set built_at = now() - interval '7 hours'`;
    const before = evidence.state.calls.length;
    await bundleJob.run(ix);
    expect(evidence.state.calls.length).toBe(before);
    expect(
      (
        await t.sql`select count(*)::int as n from proof_bundles where built_at > now() - interval '1 hour'`
      )[0]?.n,
    ).toBe(0);
    // Not a shortfall ("a read failed" would be false): its own alert, warn because the token state (the void at the
    // bell) was not confirmed at level 3. Nothing is stuck in a rebuild loop.
    await monitorAlerts(ix);
    expect(await proofAlerts(t)).toEqual([`proofLevelSameBlockToken:${S.token}:${S.day}:warn`]);
    const [sb] =
      await t.sql`select msg, detail from alerts where code = 'proofLevelSameBlockToken'`;
    expect(String(sb?.msg)).toContain("the settlement block itself changed");
    expect(sb?.detail).toMatchObject({ unset: "token", level: 2 });
    expect(
      (await t.sql`select count(*)::int as n from alerts where code = 'proofLevelStuck'`)[0]?.n,
    ).toBe(0);
  });

  test("a short bundle is rebuilt at most 8 times per day, across restarts; then one proofLevelStuck alert", async () => {
    // RPC_ARCHIVE=true on a node without archive state: every level-3 read fails, every rebuild stops at level 2.
    const evidence = scenarioEvidence(true);
    evidence.tokenState = async () => {
      throw new Error("missing trie node: state is not available");
    };
    const { t, ix } = await seeded({ archive: true, evidence });
    dbs.push(t);
    expect([(await stored(t)).level, (await stored(t)).verify_ok]).toEqual([2, true]);
    const builtAt = async () =>
      String((await t.sql`select built_at::text as b from proof_bundles`)[0]?.b);
    let rebuilds = 0;
    let ctx = ix;
    for (let i = 0; i < SHORT_REBUILD_CAP + 3; i++) {
      // Halfway, a restart: a new context with an empty in-memory book.
      if (i === 4) ctx = await testCtx(t, scenarioReader(), { evidence, archive: true });
      await t.sql`update proof_bundles set built_at = now() - interval '7 hours'`;
      const was = await builtAt();
      await bundleJob.run(ctx);
      if ((await builtAt()) !== was) rebuilds += 1;
    }
    expect(rebuilds).toBe(SHORT_REBUILD_CAP);
    const stuck =
      await t.sql`select key, severity, source, count, detail from alerts where code = 'proofLevelStuck'`;
    expect(stuck.map((a) => [a.key, a.severity, a.source, a.count])).toEqual([
      [`proofLevelStuck:${S.token}:${S.day}`, "warn", "indexer", 1],
    ]);
    // The alert names the way back: an archive restart or the manual SQL.
    expect(String(stuck[0]?.detail.requeue)).toContain(REQUEUE_SQL);
    // A rebuild for another reason (a new verifier) starts the count again and clears the stuck alert.
    await t.sql`update proof_bundles set bundle = jsonb_set(bundle, '{verification,verifier}', '"core-proof-1"')`;
    await bundleJob.run(ctx);
    expect(
      (
        await t.sql`select count(*)::int as n from alerts where code = 'proofLevelStuck' and resolved_at is null`
      )[0]?.n,
    ).toBe(0);
    await t.sql`update proof_bundles set built_at = now() - interval '7 hours'`;
    const was = await builtAt();
    await bundleJob.run(ctx);
    expect(await builtAt()).not.toBe(was);
  });

  test("a short bundle backs off from its build time, doubling, at most 6 hours", () => {
    expect([0, 1, 2, 6, 7, 40].map(shortRetryDelayS)).toEqual([
      300, 600, 1_200, 19_200, 21_600, 21_600,
    ]);
  });

  test("a close round or next round that reads back absent is a failed check (proofUnverifiable), not a shortfall", async () => {
    for (const gone of [S.closeRound, S.nextRound]) {
      const evidence = scenarioEvidence();
      evidence.state.rounds.delete(`${S.clFeed.toLowerCase()}|${gone}`); // unwritten: zeros, as OCR answers
      const { t, ix } = await seeded({ evidence });
      dbs.push(t);
      const row = await stored(t);
      expect([row.level, row.verify_ok, row.recompute_ok]).toEqual([0, false, true]);
      await monitorAlerts(ix);
      expect(await proofAlerts(t)).toEqual([`proofUnverifiable:${S.token}:${S.day}:warn`]);
    }
  });
});
