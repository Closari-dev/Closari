import { calendar, proof, settlement } from "@closari/core";
import { type Db, schema } from "@closari/db";
import { and, asc, desc, eq } from "drizzle-orm";
import type { Address } from "viem";
import type { IndexerCtx } from "../context.ts";
import { getCursor } from "../meta.ts";

const unix = (d: Date | null) => (d ? Math.floor(d.getTime() / 1_000) : null);
const date = (s: number) => (s === 0 ? null : new Date(s * 1_000));

/** What is stored when a day cannot be built (reads unavailable, no listing, no final row): no zeros stand in.
 *  `incomplete` carries the reason; level 0, `ok` false. Consumers check `isIncomplete` before reading bundle fields. */
export type IncompleteBundle = {
  incomplete: true;
  reason: string;
  token: Address;
  ticker: string;
  dayId: number;
  date: string;
  /** recomputeOk is null: no recompute ran (the proof_bundles.recompute_ok column is null too). */
  verification: Omit<proof.Verification, "recomputeOk"> & { recomputeOk: null };
};
export type StoredBundle = proof.Bundle | IncompleteBundle;
export const isIncomplete = (b: StoredBundle): b is IncompleteBundle =>
  (b as IncompleteBundle).incomplete === true;

/** The bundle as stored (null before the close is final); an `IncompleteBundle` when the day's reads were
 *  unavailable. */
export async function loadBundle(
  db: Db,
  token: Address,
  dayId: number,
): Promise<StoredBundle | null> {
  const [r] = await db
    .select({ b: schema.proofBundles.bundle })
    .from(schema.proofBundles)
    .where(and(eq(schema.proofBundles.token, token), eq(schema.proofBundles.dayId, dayId)));
  return (r?.b as StoredBundle | undefined) ?? null;
}

export type BuildResult = {
  level: number;
  verifyOk: boolean;
  /** null: no recompute ran (an incomplete or malformed bundle). */
  recomputeOk: boolean | null;
  rpc: proof.Verification["rpc"];
  /** A settled day, built from rounds read from the chain. False for an incomplete bundle and an expired day: both come
   *  from the database alone, so building them again gives the same result. */
  settled: boolean;
  /** The level stopped at 2 only on same-block level-3 notes: fixed by chain history (proof.sameBlockShortfall). */
  sameBlock?: boolean;
};

/** answer / refPrice8 with 4 decimals, toward zero (spec adjustment 18): core's definition, which level 1 compares. */
export const jumpRatio = proof.jumpRatio;

type RoundRow = typeof schema.closeRounds.$inferInsert;
type BundleRow = typeof schema.proofBundles.$inferInsert;

/** The day's evidence rounds and its bundle in one transaction: a reader never sees one without the other. */
async function store(ix: IndexerCtx, rounds: RoundRow[], row: BundleRow): Promise<void> {
  await ix.db.transaction(async (tx) => {
    const t = schema.closeRounds;
    await tx.delete(t).where(and(eq(t.token, row.token), eq(t.dayId, row.dayId)));
    if (rounds.length) await tx.insert(t).values(rounds);
    await tx
      .insert(schema.proofBundles)
      .values(row)
      .onConflictDoUpdate({
        target: [schema.proofBundles.token, schema.proofBundles.dayId],
        set: row,
      });
  });
}

async function storeIncomplete(
  ix: IndexerCtx,
  o: { token: Address; dayId: number; block: number; cursor: number; reason: string },
): Promise<BuildResult> {
  const stub: IncompleteBundle = {
    incomplete: true,
    reason: o.reason,
    token: o.token,
    ticker: ix.tickers.get(o.token) ?? o.token,
    dayId: o.dayId,
    date: calendar.isoOf(o.dayId),
    verification: {
      level: 0,
      ok: false,
      checks: { "bundle.complete": false },
      notes: [`bundle: incomplete, ${o.reason}`],
      recomputeOk: null,
      verifier: proof.VERIFIER_VERSION,
      rpc: "none",
      verifiedAtBlock: o.cursor,
    },
  };
  const row = {
    token: o.token,
    dayId: o.dayId,
    block: o.block,
    bundle: stub as unknown as Record<string, unknown>,
    level: 0,
    verifyOk: false,
    recomputeOk: null,
    rpc: "none",
    builtBlock: o.cursor,
    builtAt: new Date(),
  };
  await store(ix, [], row);
  return { level: 0, verifyOk: false, recomputeOk: null, rpc: "none", settled: false };
}

type Role = "close" | "next" | "latest" | "phaseFirst";
const written = (r: proof.RoundData | null): r is proof.RoundData =>
  r !== null && r.updatedAt !== 0;

/** The evidence rounds through the proxy, at current state (a written round never changes), as close_rounds rows:
 *  the close round, the latest round at settlement, and the round after the close round (same phase) or the next
 *  phase's earliest round (spec §4.2 step 3). An absent or unwritten round gives no evidence, which the verifier
 *  counts as a failed check on a settled day. */
async function evidence(
  ix: IndexerCtx,
  o: {
    token: Address;
    dayId: number;
    block: number;
    feed: Address;
    roundId: bigint;
    latestRoundId: bigint;
  },
): Promise<{
  round: proof.RoundData | null;
  after: proof.AfterEvidence | null;
  rows: RoundRow[];
}> {
  const r = ix.evidence;
  const rows: [Role, proof.RoundData][] = [];
  const round = await r.getRoundData(o.feed, o.roundId);
  const latest = await r.getRoundData(o.feed, o.latestRoundId);
  if (written(round)) rows.push(["close", round]);
  if (written(latest)) rows.push(["latest", latest]);
  const p = o.roundId >> 64n;
  const P = o.latestRoundId >> 64n;
  let after: proof.AfterEvidence | null = null;
  if (p === P && o.roundId === o.latestRoundId) after = { kind: "latest" };
  else if (p === P) {
    const next = await r.getRoundData(o.feed, o.roundId + 1n);
    if (written(next)) {
      after = { kind: "next", roundId: next.roundId.toString(), updatedAt: next.updatedAt };
      rows.push(["next", next]);
    }
  } else if (p + 1n === P) {
    const opening = await r.getRoundData(o.feed, (P << 64n) | 1n);
    after = {
      kind: "phaseEnd",
      nextPhaseFirst: written(opening)
        ? { roundId: opening.roundId.toString(), updatedAt: opening.updatedAt }
        : null,
    };
    if (written(opening)) rows.push(["phaseFirst", opening]);
  }
  return {
    round: written(round) ? round : null,
    after,
    rows: rows.map(([role, x]) => ({
      token: o.token,
      dayId: o.dayId,
      role,
      roundId: x.roundId,
      answer: x.answer,
      startedAt: date(x.startedAt),
      updatedAt: date(x.updatedAt),
      block: o.block,
    })),
  };
}

/** §11.4 guards. The corporate-action and pause flags are what the oracle decided, read from the day's void (the
 *  guard order makes that exact: a CORP_ACTION day fired guard 1, an ORACLE_PAUSED day guard 2, any other day neither).
 *  On a CORP_ACTION day the oracle never reads the pause, so `oraclePaused` is null: unverified at every level. Level 3
 *  (an archive RPC) then reads the token's state at the settling block and checks both against it; the builder does
 *  not take them from that state, so a change later in the settling block stays a note instead of a mismatch. */
function guardsOf(i: {
  closeTs: number;
  dayVoid: number;
  answer: bigint;
  updatedAt: number;
  ref8: bigint;
}): proof.Guards {
  const corpAction = i.dayVoid === settlement.VoidReason.CORP_ACTION;
  return {
    corpAction,
    oraclePaused: corpAction ? null : i.dayVoid === settlement.VoidReason.ORACLE_PAUSED,
    answerOk: i.answer > 0n && i.answer <= settlement.INT64_MAX,
    ageSec: i.closeTs - i.updatedAt,
    staleMaxSec: settlement.CL_STALE_MAX,
    jumpRatio: jumpRatio(i.answer, i.ref8),
    refPrice8: i.ref8.toString(),
  };
}

/** Spec §11.4 for one (token, day): built once its close is final, rebuilt after a reorg or a later market final.
 *  A final close that cannot be built (no listing, no DayFinal row, unreadable listing) is stored as an incomplete
 *  bundle with the reason, so it never waits in the job's queue. Null only while the close is not final. An RPC
 *  error while reading the evidence throws (the job backs off and tries again). */
export async function buildBundle(
  ix: IndexerCtx,
  token: Address,
  dayId: number,
): Promise<BuildResult | null> {
  const [st] = await ix.db
    .select()
    .from(schema.settlements)
    .where(
      and(
        eq(schema.settlements.token, token),
        eq(schema.settlements.dayId, dayId),
        eq(schema.settlements.kind, 0),
      ),
    );
  if (st && !st.final) return null;
  const [listing] = await ix.db
    .select()
    .from(schema.listings)
    .where(and(eq(schema.listings.token, token), eq(schema.listings.dayId, dayId)));
  const f = schema.settlementFinals;
  const [fin] = await ix.db
    .select()
    .from(f)
    .where(and(eq(f.token, token), eq(f.dayId, dayId), eq(f.kind, 0)))
    .orderBy(desc(f.block), desc(f.logIndex))
    .limit(1);
  const c = schema.closeSettlements;
  const [cs] = await ix.db
    .select()
    .from(c)
    .where(and(eq(c.token, token), eq(c.dayId, dayId)))
    .orderBy(desc(c.block), desc(c.logIndex))
    .limit(1);
  const cursor = Number((await getCursor(ix.db))?.block ?? 0n);
  const ticker = ix.tickers.get(token) ?? token;
  const day = calendar.isoOf(dayId);
  const block = fin?.block ?? st?.finalBlock ?? cursor;
  const missing = !st
    ? "no close settlement is indexed for the day"
    : !listing
      ? "no DayListed row is indexed for the day"
      : !fin
        ? "no DayFinal row is indexed for the day"
        : listing.readsUnavailable
          ? "the day's on-chain reads (dayInfo) were unavailable when it was listed"
          : listing.clFeed === null ||
              listing.tieBandBps === null ||
              listing.createdTs === null ||
              listing.closeTs === null
            ? "the listing lacks its feed, band or session times"
            : null;
  const clFeed = listing?.clFeed;
  const band = listing?.tieBandBps;
  const createdTs = unix(listing?.createdTs ?? null);
  const closeTs = unix(listing?.closeTs ?? null);
  if (
    missing ||
    !listing ||
    !fin ||
    !clFeed ||
    band === null ||
    band === undefined ||
    createdTs === null ||
    closeTs === null
  )
    return storeIncomplete(ix, {
      token,
      dayId,
      block,
      cursor,
      reason: missing ?? "the listing is incomplete",
    });

  let close: proof.CloseEvidence;
  let rounds: RoundRow[] = [];
  if (!cs) {
    close = {
      final: true,
      dayVoid: settlement.voidReasonName(fin.dayVoid),
      price8: "0",
      finalKind: "expired",
      finalTx: fin.tx,
      finalBlock: fin.block,
      settler: null,
      round: null,
      after: null,
      latestRoundIdAtSettle: null,
      guards: null,
    };
  } else {
    const ev = await evidence(ix, {
      token,
      dayId,
      block: fin.block,
      feed: clFeed,
      roundId: cs.roundId,
      latestRoundId: cs.latestRoundId,
    });
    rounds = ev.rows;
    const updatedAt = ev.round?.updatedAt ?? unix(cs.updatedAt) ?? 0;
    close = {
      final: true,
      dayVoid: settlement.voidReasonName(fin.dayVoid),
      price8: fin.price8.toString(),
      finalKind: "settled",
      finalTx: fin.tx,
      finalBlock: fin.block,
      settler: cs.sender,
      round: ev.round
        ? {
            roundId: cs.roundId.toString(),
            phase: Number(cs.roundId >> 64n),
            answer: ev.round.answer.toString(),
            startedAt: ev.round.startedAt,
            updatedAt: ev.round.updatedAt,
            ageAtBellSec: closeTs - ev.round.updatedAt,
          }
        : null,
      after: ev.after,
      latestRoundIdAtSettle: cs.latestRoundId.toString(),
      guards: guardsOf({
        closeTs,
        dayVoid: fin.dayVoid,
        answer: cs.answer,
        updatedAt,
        ref8: listing.refPrice8,
      }),
    };
  }
  const ms = await ix.db
    .select()
    .from(schema.markets)
    .where(and(eq(schema.markets.token, token), eq(schema.markets.dayId, dayId)))
    .orderBy(asc(schema.markets.slot));
  const bundle: proof.Bundle = {
    token,
    ticker,
    dayId,
    date: day,
    createdTs,
    clFeed,
    multiplierSnapshot: listing.multiplier.toString(),
    refPrice8: listing.refPrice8.toString(),
    refRoundId: listing.refRoundId.toString(),
    tieBandBps: band,
    closeTs,
    close,
    markets: ms.map((m) => ({
      address: m.address,
      kind: settlement.kindName(m.kind),
      edges8: m.edgesPrice8,
      tieZones8: m.edgesPrice8.map(
        (e) => settlement.tieZoneBounds(BigInt(e), band).map(String) as [string, string],
      ),
      state: settlement.stateName(m.state),
      winner: m.winner,
      voidReason: m.voidReason === null ? null : settlement.voidReasonName(m.voidReason),
      voidPricesWad: m.voidPricesWad ?? [],
      settlePrice8: m.settlePrice8?.toString() ?? null,
      recomputed: null,
    })),
    verification: null,
  };
  const v = await proof.verifyBundle(bundle, ix.evidence);
  bundle.verification = {
    level: v.level,
    ok: v.ok,
    checks: v.checks,
    notes: v.notes,
    recomputeOk: v.recomputeOk,
    verifier: v.verifier,
    rpc: v.rpc,
    verifiedAtBlock: v.verifiedAtBlock,
  };
  bundle.markets.forEach((m, i) => {
    m.recomputed = v.markets[i] ?? null;
  });
  const row = {
    token,
    dayId,
    block,
    bundle: bundle as unknown as Record<string, unknown>,
    level: v.level,
    verifyOk: v.ok,
    recomputeOk: v.recomputeOk,
    rpc: v.rpc,
    builtBlock: cursor,
    builtAt: new Date(),
  };
  await store(ix, rounds, row);
  return {
    level: v.level,
    verifyOk: v.ok,
    recomputeOk: v.recomputeOk,
    rpc: v.rpc,
    settled: close.finalKind === "settled",
    sameBlock: proof.sameBlockShortfall(v),
  };
}
