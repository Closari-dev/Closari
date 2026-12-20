import { afterAll, describe, expect, test } from "bun:test";
import { settlementOracleAbi } from "@closari/core";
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
      false,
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

  test("an accumulator update has ok=false until its guardian set is pinned", async () => {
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
    expect([row?.level, row?.verify_ok, row?.set_known, row?.format]).toEqual([
      1,
      false,
      "false",
      "accumulator",
    ]);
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
});
