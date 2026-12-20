import { calendar, proof, settlement } from "@closari/core";
import { type Db, schema } from "@closari/db";
import { safeErrorText } from "@closari/service";
import { and, asc, eq } from "drizzle-orm";
import type { Address, Hex } from "viem";
import type { IndexerCtx } from "../context.ts";
import { getCursor } from "../meta.ts";
import { fetchSubmissionUpdate } from "./updates.ts";

const unix = (d: Date | null) => (d ? Math.floor(d.getTime() / 1_000) : null);

/** What is stored when a day cannot be built (reads unavailable, no listing, no final row): no zeros stand in. `incomplete` carries
 *  the reason; level 0, `ok` false. Consumers check `isIncomplete` before reading bundle fields. */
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

/** The publish-time window the verifier will use for a submission (calendar anchors), to pick the same update from
 *  a multi-feed batch; null when the date has no session. */
function windowFor(
  dayId: number,
  kind: 0 | 1,
  tier: number,
): { lo: number; hi: number } | undefined {
  try {
    const s = calendar.sessionFor(calendar.isoOf(dayId));
    if (!s) return undefined;
    return kind === 0
      ? settlement.tierWindow("close", s.closeTs, tier)
      : settlement.tierWindow("open", s.openTs, tier);
  } catch {
    return undefined;
  }
}

/** The update fee at the submission's block; null (logged, retried by the job) when the RPC cannot serve it. */
async function readFee(
  ix: IndexerCtx,
  updateData: Hex[],
  block: number,
  tx: Hex,
): Promise<bigint | null> {
  try {
    return await ix.reader.updateFee(updateData, BigInt(block));
  } catch (e) {
    ix.log("warn", "update fee unavailable", { tx, error: safeErrorText(e) });
    return null;
  }
}

/** Fetches and archives the update bytes of every submission not fetched yet (and retries the unavailable ones:
 *  a rebuild is rare and a trace may be on offer by now). RPC reads happen here, never inside a transaction. */
async function ensureUpdates(
  ix: IndexerCtx,
  token: Address,
  dayId: number,
  pythId: Hex,
): Promise<void> {
  const s = schema.settlementSubmissions;
  const subs = await ix.db
    .select()
    .from(s)
    .where(and(eq(s.token, token), eq(s.dayId, dayId)));
  for (const sub of subs) {
    if (sub.updateSource && sub.updateSource !== "unavailable") {
      // Bytes are archived; an update fee that could not be read then is read again now.
      if (sub.updateData && sub.updateFeeWei === null) {
        const fee = await readFee(ix, sub.updateData as Hex[], sub.block, sub.tx);
        if (fee !== null)
          await ix.db
            .update(s)
            .set({ updateFeeWei: fee })
            .where(and(eq(s.tx, sub.tx), eq(s.logIndex, sub.logIndex)));
      }
      continue;
    }
    const kind = sub.kind as 0 | 1;
    const f = await fetchSubmissionUpdate(ix.reader, ix.contracts.oracle, {
      tx: sub.tx,
      token,
      dayId,
      kind,
      tier: sub.tier,
    });
    const found = f.updateData
      ? proof.decodeUpdateFor(f.updateData, pythId, windowFor(dayId, kind, sub.tier))
      : null;
    const fee = f.updateData ? await readFee(ix, f.updateData, sub.block, sub.tx) : null;
    await ix.db.transaction(async (tx) => {
      await tx
        .update(s)
        // `decoded` holds the decoded fields, or { reason } when the bytes are unavailable.
        .set({
          updateSource: f.source,
          updateData: f.updateData,
          decoded: found ? found.decoded : f.reason ? { reason: f.reason } : null,
          updateFeeWei: fee,
        })
        .where(and(eq(s.tx, sub.tx), eq(s.logIndex, sub.logIndex)));
      if (found)
        await tx
          .insert(schema.pythUpdates)
          .values({
            pythId: found.decoded.feedId,
            publishTime: new Date(found.decoded.publishTime * 1_000),
            prevPublishTime: new Date(found.decoded.prevPublishTime * 1_000),
            price: BigInt(found.decoded.price),
            conf: BigInt(found.decoded.conf),
            expo: found.decoded.expo,
            raw: found.raw,
            source: f.source,
            tx: sub.tx,
            block: sub.block,
          })
          .onConflictDoNothing();
    });
  }
}

async function side(
  db: Db,
  token: Address,
  dayId: number,
  kind: 0 | 1,
): Promise<proof.SideResult | null> {
  const [st] = await db
    .select()
    .from(schema.settlements)
    .where(
      and(
        eq(schema.settlements.token, token),
        eq(schema.settlements.dayId, dayId),
        eq(schema.settlements.kind, kind),
      ),
    );
  if (!st) return null;
  const s = schema.settlementSubmissions;
  const subs = await db
    .select()
    .from(s)
    .where(and(eq(s.token, token), eq(s.dayId, dayId), eq(s.kind, kind)))
    .orderBy(asc(s.block), asc(s.logIndex));
  return {
    final: st.final,
    tier: settlement.tierName(st.tier),
    price8: st.price8?.toString() ?? null,
    conf8: st.conf8?.toString() ?? null,
    publishTime: unix(st.publishTime),
    firstSubmitTs: unix(st.firstSubmitTs),
    dayVoid: settlement.voidReasonName(st.dayVoid),
    finalKind: st.finalKind,
    finalTx: st.finalTx,
    submissions: subs.map((x) => {
      const dec = x.decoded as proof.DecodedPrice | { reason: string } | null;
      return {
        tx: x.tx,
        block: x.block,
        sender: x.sender,
        tier: settlement.tierName(x.tier),
        price8: x.price8.toString(),
        conf8: x.conf8.toString(),
        publishTime: unix(x.publishTime),
        updateFeeWei: x.updateFeeWei?.toString() ?? null,
        updateData: (x.updateData as Hex[] | null) ?? null,
        decoded: dec && "feedId" in dec ? dec : null,
        source: (x.updateSource ?? "unavailable") as proof.Submission["source"],
        ...(dec && !("feedId" in dec) && dec.reason ? { reason: dec.reason } : {}),
      };
    }),
  };
}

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
  /** null: no recompute ran (an incomplete bundle). */
  recomputeOk: boolean | null;
  unavailable: boolean;
};

/** Stores a bundle that says it is incomplete, and why: level 0, not ok, `recompute_ok` null (nothing was
 *  recomputed, so the monitor cannot read it as a mismatch), `unavailable` true (it belongs under "proof
 *  unverifiable"). */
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
    unavailable: true,
    builtBlock: o.cursor,
    builtAt: new Date(),
  };
  await ix.db
    .insert(schema.proofBundles)
    .values(row)
    .onConflictDoUpdate({
      target: [schema.proofBundles.token, schema.proofBundles.dayId],
      set: row,
    });
  return { level: 0, verifyOk: false, recomputeOk: null, unavailable: true };
}

/** Spec §6.6 for one (token, day): built once its close is final, rebuilt after a reorg or a later market final.
 *  A final close that cannot be built (no listing, no DayFinal row, unreadable listing) is stored as an incomplete
 *  bundle with the reason, so it never waits in the job's queue. Null only while the close is not final. */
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
    .where(and(eq(f.token, token), eq(f.dayId, dayId), eq(f.kind, 0)));
  const cursor = Number((await getCursor(ix.db))?.block ?? 0n);
  const ticker = ix.tickers.get(token) ?? token;
  const date = calendar.isoOf(dayId);
  const block = fin?.block ?? st?.finalBlock ?? cursor;
  const missing = !st
    ? "no close settlement is indexed for the day"
    : !listing
      ? "no DayListed row is indexed for the day"
      : !fin
        ? "no DayFinal row is indexed for the day"
        : listing.readsUnavailable
          ? "the day's on-chain reads (dayInfo) were unavailable when it was listed"
          : listing.pythId === null ||
              listing.clFeed === null ||
              listing.openTs === null ||
              listing.closeTs === null
            ? "the listing lacks its feed ids or session times"
            : null;
  const pythId = listing?.pythId;
  const clFeed = listing?.clFeed;
  const openTs = unix(listing?.openTs ?? null);
  const closeTs = unix(listing?.closeTs ?? null);
  if (missing || !listing || !pythId || !clFeed || openTs === null || closeTs === null)
    return storeIncomplete(ix, {
      token,
      dayId,
      block,
      cursor,
      reason: missing ?? "the listing is incomplete",
    });
  await ensureUpdates(ix, token, dayId, pythId);
  const close = await side(ix.db, token, dayId, 0);
  if (!close)
    return storeIncomplete(ix, {
      token,
      dayId,
      block,
      cursor,
      reason: "no close settlement is indexed for the day",
    });
  const open = await side(ix.db, token, dayId, 1);
  const [cc] = await ix.db
    .select()
    .from(schema.crossChecks)
    .where(and(eq(schema.crossChecks.token, token), eq(schema.crossChecks.dayId, dayId)))
    .orderBy(asc(schema.crossChecks.block), asc(schema.crossChecks.logIndex))
    .limit(1);
  const ms = await ix.db
    .select()
    .from(schema.markets)
    .where(and(eq(schema.markets.token, token), eq(schema.markets.dayId, dayId)))
    .orderBy(asc(schema.markets.slot));
  const bundle: proof.Bundle = {
    token,
    ticker,
    dayId,
    date,
    pythId,
    clFeed,
    multiplierSnapshot: listing.multiplier.toString(),
    refPrice8: listing.refPrice8.toString(),
    openTs,
    closeTs,
    close,
    crossCheck: cc
      ? {
          available: true,
          roundId: cc.roundId.toString(),
          answer8: cc.answer.toString(),
          updatedAt: unix(cc.updatedAt),
          fresh: cc.fresh,
          diffBps: cc.diffBps.toString(),
        }
      : {
          available: false,
          roundId: null,
          answer8: null,
          updatedAt: null,
          fresh: false,
          diffBps: null,
        },
    open,
    markets: ms.map((m) => ({
      address: m.address,
      kind: settlement.kindName(m.kind),
      edges8: m.edgesPrice8,
      state: settlement.stateName(m.state),
      winner: m.winner,
      voidReason: m.voidReason === null ? null : settlement.voidReasonName(m.voidReason),
      voidPricesWad: m.voidPricesWad ?? [],
      settlePrice8: m.settlePrice8?.toString() ?? null,
      recomputed: null,
    })),
    verification: null,
  };
  const v = await proof.verifyBundle(bundle, { block: cursor });
  bundle.verification = {
    level: v.level,
    ok: v.ok,
    checks: v.checks,
    notes: v.notes,
    recomputeOk: v.recomputeOk,
    verifier: v.verifier,
    verifiedAtBlock: v.verifiedAtBlock,
    trust: proof.trustFingerprint(),
  };
  bundle.markets.forEach((m, i) => {
    m.recomputed = v.markets[i] ?? null;
  });
  const unavailable = [...close.submissions, ...(open?.submissions ?? [])].some(
    (x) => x.source === "unavailable",
  );
  const row = {
    token,
    dayId,
    block: block,
    bundle: bundle as unknown as Record<string, unknown>,
    level: v.level,
    verifyOk: v.ok,
    recomputeOk: v.recomputeOk,
    unavailable,
    builtBlock: cursor,
    builtAt: new Date(),
  };
  await ix.db
    .insert(schema.proofBundles)
    .values(row)
    .onConflictDoUpdate({
      target: [schema.proofBundles.token, schema.proofBundles.dayId],
      set: row,
    });
  return { level: v.level, verifyOk: v.ok, recomputeOk: v.recomputeOk, unavailable };
}
