import { schema, type Tx, toBytes } from "@closari/db";
import { and, asc, desc, sql as dsql, eq, inArray, isNotNull, lt, notInArray } from "drizzle-orm";
import type { Address, Hex } from "viem";
import { getAddress } from "viem";
import type { DeriveStep, Touched } from "../context.ts";

const NO_PRICE = 6;
const NO_OPEN = 7;
const rows = async <T>(tx: Tx, q: ReturnType<typeof dsql>) =>
  (await tx.execute(q)) as unknown as T[];

export async function refreshAsset(tx: Tx, token: Address): Promise<void> {
  const [ev] = await tx
    .select()
    .from(schema.configEvents)
    .where(
      and(
        eq(schema.configEvents.kind, "AssetSet"),
        dsql`${schema.configEvents.args}->>'token' = ${token}`,
      ),
    )
    .orderBy(desc(schema.configEvents.block), desc(schema.configEvents.logIndex))
    .limit(1);
  if (!ev) {
    await tx.delete(schema.assets).where(eq(schema.assets.token, token));
    return;
  }
  const a = ev.args as {
    asset: Record<string, string | number | boolean>;
    ticker: string;
    tickerSource: string;
  };
  const v = {
    token,
    ticker: a.ticker,
    tickerSource: a.tickerSource,
    pythId: a.asset.pythId as Hex,
    clFeed: getAddress(a.asset.clFeed as string),
    tickPrice8: BigInt(a.asset.tickPrice8 as string | number),
    budgetAbove: BigInt(a.asset.budgetAbove as string),
    budgetRange: BigInt(a.asset.budgetRange as string),
    budgetUpDown: BigInt(a.asset.budgetUpDown as string),
    volBps: Number(a.asset.volBps),
    listed: Boolean(a.asset.listed),
    assetBlock: ev.block,
  };
  await tx
    .insert(schema.assets)
    .values(v)
    .onConflictDoUpdate({ target: schema.assets.token, set: v });
}

export async function refreshDay(tx: Tx, dayId: number): Promise<void> {
  const c = schema.configEvents;
  const [session] = await tx
    .select()
    .from(c)
    .where(and(eq(c.kind, "SessionSet"), dsql`${c.args}->>'dayId' = ${String(dayId)}`))
    .orderBy(desc(c.block), desc(c.logIndex))
    .limit(1);
  const skips = await rows<{ token: string; skip: boolean }>(
    tx,
    dsql`select distinct on (args->>'token') args->>'token' as token, (args->>'skip')::boolean as skip
         from config_events where kind = 'SkipSet' and args->>'dayId' = ${String(dayId)}
         order by args->>'token', block desc, log_index desc`,
  );
  const [listed] = await tx
    .select({ n: schema.listings.dayId })
    .from(schema.listings)
    .where(eq(schema.listings.dayId, dayId))
    .limit(1);
  const skipped = skips
    .filter((s) => s.skip)
    .map((s) => getAddress(s.token))
    .sort();
  if (!session && !skipped.length && !listed) {
    await tx.delete(schema.calendarDays).where(eq(schema.calendarDays.dayId, dayId));
    return;
  }
  const s = session?.args as { openTs: string; closeTs: string } | undefined;
  const open = s ? Number(s.openTs) : 0;
  const close = s ? Number(s.closeTs) : 0;
  const v = {
    dayId,
    openTs: close ? new Date(open * 1_000) : null,
    closeTs: close ? new Date(close * 1_000) : null,
    earlyClose: close !== 0 && close - open < 23_400,
    onchain: close !== 0,
    skipped,
    listed: Boolean(listed),
  };
  await tx
    .insert(schema.calendarDays)
    .values(v)
    .onConflictDoUpdate({ target: schema.calendarDays.dayId, set: v });
}

/** Every mutable column of a market from its own event rows (so a reorg that orphans a Resolved, a Voided or a
 *  Swept rolls the market back): state, winner, void reason and prices, settle price, final block, swept, the
 *  amount the pool's Swept returned and the fees the router pulled. */
export async function refreshMarket(tx: Tx, market: Address): Promise<void> {
  const evs = await tx
    .select()
    .from(schema.marketEvents)
    .where(eq(schema.marketEvents.market, market))
    .orderBy(asc(schema.marketEvents.block), asc(schema.marketEvents.logIndex));
  const fin = evs.filter((e) => e.kind === "Resolved" || e.kind === "Voided").at(-1);
  const fa = (fin?.args ?? {}) as {
    winner?: number;
    settlePrice8?: string;
    reason?: number;
    voidPricesWad?: string[];
  };
  const [swept] = await tx
    .select({ assets: schema.poolEvents.assets })
    .from(schema.poolEvents)
    .where(and(eq(schema.poolEvents.kind, "swept"), eq(schema.poolEvents.market, market)))
    .orderBy(desc(schema.poolEvents.block), desc(schema.poolEvents.logIndex))
    .limit(1);
  const [dist] = await tx
    .select({ total: schema.feeDistributions.total })
    .from(schema.feeDistributions)
    .where(eq(schema.feeDistributions.market, market));
  await tx
    .update(schema.markets)
    .set({
      state: fin ? (fin.kind === "Resolved" ? 1 : 2) : 0,
      winner: fin?.kind === "Resolved" ? Number(fa.winner) : null,
      voidReason: fin?.kind === "Voided" ? Number(fa.reason) : null,
      voidPricesWad: fin?.kind === "Voided" ? (fa.voidPricesWad ?? []) : null,
      settlePrice8: fin?.kind === "Resolved" ? BigInt(fa.settlePrice8 as string) : null,
      finalBlock: fin?.block ?? null,
      swept: evs.some((e) => e.kind === "Swept"),
      sweptToPool: swept?.assets ?? null,
      feesPulled: dist?.total ?? null,
    })
    .where(eq(schema.markets.address, market));
}

export async function refreshPositions(tx: Tx, market: Address, owner: Address): Promise<void> {
  const agg = await rows<{
    outcome: number;
    shares: string;
    fees: string;
    net: string;
    last: string;
  }>(
    tx,
    dsql`select outcome,
           sum(case when is_buy then shares else -shares end)::text as shares,
           sum(fee)::text as fees,
           sum(case when is_buy then gross + fee else -(gross - fee) end)::text as net,
           max(block)::text as last
         from trades where market = ${toBytes(market)} and owner = ${toBytes(owner)} group by outcome`,
  );
  const p = schema.positions;
  const keep = agg.map((r) => Number(r.outcome));
  await tx
    .delete(p)
    .where(
      and(
        eq(p.market, market),
        eq(p.owner, owner),
        keep.length ? notInArray(p.outcome, keep) : undefined,
      ),
    );
  for (const r of agg) {
    const shares = BigInt(r.shares);
    await tx
      .insert(p)
      .values({
        market,
        owner,
        outcome: Number(r.outcome),
        shares,
        feesPaid: BigInt(r.fees),
        netPaid: BigInt(r.net),
        lastBlock: Number(r.last),
        checkedBlock: null,
      })
      .onConflictDoUpdate({
        target: [p.market, p.owner, p.outcome],
        set: {
          shares,
          feesPaid: BigInt(r.fees),
          netPaid: BigInt(r.net),
          lastBlock: Number(r.last),
          // A check stays valid only while the indexed shares are the ones it compared.
          checkedBlock: dsql`case when ${p.shares} = ${shares.toString()}::numeric then ${p.checkedBlock} else null end`,
        },
      });
  }
}

export async function refreshPnl(tx: Tx, market: Address, account: Address): Promise<void> {
  const [t] = await rows<{ paid: string; received: string; n: string }>(
    tx,
    dsql`select coalesce(sum(gross + fee) filter (where is_buy), 0)::text as paid,
                coalesce(sum(gross - fee) filter (where not is_buy), 0)::text as received, count(*)::text as n
         from trades where market = ${toBytes(market)} and owner = ${toBytes(account)}`,
  );
  const ce = await tx
    .select()
    .from(schema.claimEvents)
    .where(and(eq(schema.claimEvents.market, market), eq(schema.claimEvents.account, account)))
    .orderBy(asc(schema.claimEvents.block), asc(schema.claimEvents.logIndex));
  if (Number(t?.n ?? 0) === 0 && ce.length === 0) {
    await tx
      .delete(schema.pnl)
      .where(and(eq(schema.pnl.market, market), eq(schema.pnl.account, account)));
    return;
  }
  const paid = BigInt(t?.paid ?? 0);
  const received = BigInt(t?.received ?? 0);
  const claimed = ce.filter((e) => e.kind === "Claimed").reduce((s, e) => s + e.amount, 0n);
  const last = ce.at(-1);
  const [fin] = await tx
    .select()
    .from(schema.marketEvents)
    .where(
      and(
        eq(schema.marketEvents.market, market),
        inArray(schema.marketEvents.kind, ["Resolved", "Voided"]),
      ),
    )
    .orderBy(desc(schema.marketEvents.block), desc(schema.marketEvents.logIndex))
    .limit(1);
  const atFinal = fin
    ? BigInt(
        (fin.args as { claimables?: Record<string, string> }).claimables?.[account.toLowerCase()] ??
          "0",
      )
    : 0n;
  const v = {
    market,
    account,
    paid,
    received,
    claimed,
    claimStatus: last ? (last.kind === "Claimed" ? "paid" : "deferred") : null,
    resultAtFinal: fin ? received + (claimed > 0n ? claimed : atFinal) - paid : null,
  };
  await tx
    .insert(schema.pnl)
    .values(v)
    .onConflictDoUpdate({ target: [schema.pnl.market, schema.pnl.account], set: v });
}

export async function refreshPnlMarket(tx: Tx, market: Address): Promise<void> {
  const accts = await rows<{ a: Buffer }>(
    tx,
    dsql`select distinct owner as a from trades where market = ${toBytes(market)}
         union select distinct account from claim_events where market = ${toBytes(market)}
         union select account from pnl where market = ${toBytes(market)}`,
  );
  for (const r of accts)
    await refreshPnl(tx, market, getAddress(`0x${Buffer.from(r.a).toString("hex")}`));
}

export async function refreshClaim(tx: Tx, market: Address, account: Address): Promise<void> {
  const c = schema.claimEvents;
  const [last] = await tx
    .select()
    .from(c)
    .where(and(eq(c.market, market), eq(c.account, account)))
    .orderBy(desc(c.block), desc(c.logIndex))
    .limit(1);
  if (!last) {
    await tx
      .delete(schema.claims)
      .where(and(eq(schema.claims.market, market), eq(schema.claims.account, account)));
    return;
  }
  const v = {
    market,
    account,
    amount: last.amount,
    status: last.kind === "Claimed" ? "paid" : "deferred",
    tx: last.tx,
    block: last.block,
  };
  await tx
    .insert(schema.claims)
    .values(v)
    .onConflictDoUpdate({ target: [schema.claims.market, schema.claims.account], set: v });
}

export async function refreshSettlement(
  tx: Tx,
  token: Address,
  dayId: number,
  kind: 0 | 1,
): Promise<void> {
  const s = schema.settlementSubmissions;
  const subs = await tx
    .select()
    .from(s)
    .where(and(eq(s.token, token), eq(s.dayId, dayId), eq(s.kind, kind)))
    .orderBy(asc(s.block), asc(s.logIndex));
  const f = schema.settlementFinals;
  const [fin] = await tx
    .select()
    .from(f)
    .where(and(eq(f.token, token), eq(f.dayId, dayId), eq(f.kind, kind)))
    .orderBy(desc(f.block), desc(f.logIndex))
    .limit(1);
  const key = and(
    eq(schema.settlements.token, token),
    eq(schema.settlements.dayId, dayId),
    eq(schema.settlements.kind, kind),
  );
  if (!subs.length && !fin) {
    await tx.delete(schema.settlements).where(key);
    return;
  }
  const cc =
    kind === 0
      ? (
          await tx
            .select()
            .from(schema.crossChecks)
            .where(and(eq(schema.crossChecks.token, token), eq(schema.crossChecks.dayId, dayId)))
            .orderBy(asc(schema.crossChecks.block), asc(schema.crossChecks.logIndex))
            .limit(1)
        )[0]
      : undefined;
  const last = subs.at(-1);
  const tierA = subs.find((x) => x.tier === 3 && fin && x.tx === fin.tx);
  const finalKind = !fin
    ? null
    : kind === 0
      ? fin.dayVoid === NO_PRICE && !subs.length
        ? "voidExpired"
        : tierA
          ? "tierA"
          : "finalize"
      : fin.dayVoid === NO_OPEN
        ? "voidNoOpen"
        : tierA
          ? "tierA"
          : "finalize";
  const v = {
    token,
    dayId,
    kind,
    tier: subs.reduce((m, x) => Math.max(m, x.tier), 0),
    price8: last?.price8 ?? null,
    conf8: last?.conf8 ?? null,
    publishTime: last?.publishTime ?? null,
    firstSubmitTs: subs[0]?.ts ?? null,
    clRoundId: cc?.roundId ?? null,
    clAnswer8: cc?.answer ?? null,
    clUpdatedAt: cc?.updatedAt ?? null,
    clFresh: cc ? cc.fresh : null,
    diffBps: cc?.diffBps ?? null,
    dayVoid: fin?.dayVoid ?? 0,
    final: Boolean(fin),
    finalKind,
    finalTx: fin?.tx ?? null,
    finalBlock: fin?.block ?? null,
    tx: last?.tx ?? null,
  };
  await tx
    .insert(schema.settlements)
    .values(v)
    .onConflictDoUpdate({
      target: [schema.settlements.token, schema.settlements.dayId, schema.settlements.kind],
      set: v,
    });
}

/** A queued withdrawal from its WithdrawQueued row and, once processed, its WithdrawProcessed row. In processQueue
 *  a refused payout emits WithdrawDeferred(receiver, assets) just before WithdrawProcessed(id, assets), so the
 *  request was deferred when the log right before its WithdrawProcessed (log index − 1, same transaction) is a
 *  WithdrawDeferred of the same amount. That row also names the receiver when the WithdrawQueued row could not
 *  (requests(id) already deleted when it was read). The amount still owed is owedWithdrawal(receiver) on the pool,
 *  never a sum of these rows. */
export async function refreshRequest(tx: Tx, id: bigint): Promise<void> {
  const p = schema.poolEvents;
  const [q] = await tx
    .select()
    .from(p)
    .where(and(eq(p.kind, "withdrawQueued"), eq(p.requestId, id)))
    .orderBy(desc(p.block), desc(p.logIndex))
    .limit(1);
  if (!q) {
    await tx.delete(schema.withdrawRequests).where(eq(schema.withdrawRequests.id, id));
    return;
  }
  const [done] = await tx
    .select()
    .from(p)
    .where(and(eq(p.kind, "withdrawProcessed"), eq(p.requestId, id)))
    .orderBy(desc(p.block), desc(p.logIndex))
    .limit(1);
  const [before] = done
    ? await tx
        .select()
        .from(p)
        .where(and(eq(p.tx, done.tx), lt(p.logIndex, done.logIndex)))
        .orderBy(desc(p.logIndex))
        .limit(1)
    : [];
  const deferredRow =
    before?.kind === "withdrawDeferred" &&
    done !== undefined &&
    before.logIndex === done.logIndex - 1 &&
    before.assets === done.assets &&
    (q.receiver === null || before.receiver === q.receiver)
      ? before
      : undefined;
  const v = {
    id,
    owner: q.account as Address,
    receiver: q.receiver ?? deferredRow?.receiver ?? null,
    shares: q.shares as bigint,
    requestedAt: q.requestedAt,
    processedAssets: done?.assets ?? null,
    processedBlock: done?.block ?? null,
    deferred: deferredRow !== undefined,
    readsUnavailable: q.readsUnavailable,
    block: q.block,
  };
  await tx
    .insert(schema.withdrawRequests)
    .values(v)
    .onConflictDoUpdate({ target: schema.withdrawRequests.id, set: v });
}

export async function refreshBuilder(tx: Tx, builder: Address, market: Address): Promise<void> {
  const [f] = await rows<{ fees: string | null }>(
    tx,
    dsql`select sum(fee)::text as fees from trades where builder = ${toBytes(builder)} and market = ${toBytes(market)}`,
  );
  const key = and(
    eq(schema.builderAccruals.builder, builder),
    eq(schema.builderAccruals.market, market),
  );
  if (!f?.fees) {
    await tx.delete(schema.builderAccruals).where(key);
    return;
  }
  const fees = BigInt(f.fees);
  const claimed =
    (
      await rows<{ x: number }>(
        tx,
        dsql`select 1 as x from router_events where kind = 'BuilderClaimed' and account = ${toBytes(builder)}
           and (args->'flags'->>${market})::boolean is true limit 1`,
      )
    ).length > 0;
  const v = { builder, market, fees, amount: (fees * 500n) / 10_000n, claimed };
  await tx
    .insert(schema.builderAccruals)
    .values(v)
    .onConflictDoUpdate({
      target: [schema.builderAccruals.builder, schema.builderAccruals.market],
      set: v,
    });
}

export async function refreshBuilderMarket(tx: Tx, market: Address): Promise<void> {
  const bs = await tx
    .selectDistinct({ b: schema.trades.builder })
    .from(schema.trades)
    .where(and(eq(schema.trades.market, market), isNotNull(schema.trades.builder)));
  // Rows already stored too: after a rewind a builder may have no trade left on the market.
  const stored = await tx
    .select({ b: schema.builderAccruals.builder })
    .from(schema.builderAccruals)
    .where(eq(schema.builderAccruals.market, market));
  const all = new Set<Address>([
    ...bs.flatMap((r) => (r.b ? [r.b] : [])),
    ...stored.map((r) => r.b),
  ]);
  for (const b of all) await refreshBuilder(tx, b, market);
}

const split = (k: string) => k.split("|") as [string, string, string?];

/** Recomputes every state row the page (or a rewind) touched. */
export async function refreshTouched(tx: Tx, t: Touched): Promise<void> {
  for (const a of t.assets) await refreshAsset(tx, a);
  for (const d of t.days) await refreshDay(tx, d);
  for (const m of t.markets) await refreshMarket(tx, m);
  for (const k of t.positions) {
    const [m, o] = split(k);
    await refreshPositions(tx, m as Address, o as Address);
  }
  for (const k of t.claims) {
    const [m, a] = split(k);
    await refreshClaim(tx, m as Address, a as Address);
  }
  for (const m of t.pnlMarkets) await refreshPnlMarket(tx, m);
  for (const k of t.pnl) {
    const [m, a] = split(k);
    if (!t.pnlMarkets.has(m as Address)) await refreshPnl(tx, m as Address, a as Address);
  }
  for (const k of t.settlements) {
    const [token, day, kind] = split(k);
    await refreshSettlement(tx, token as Address, Number(day), Number(kind) as 0 | 1);
  }
  for (const id of t.requests) await refreshRequest(tx, id);
  for (const m of t.builderMarkets) await refreshBuilderMarket(tx, m);
  for (const k of t.builders) {
    const [bld, m] = split(k);
    await refreshBuilder(tx, bld as Address, m as Address);
  }
}

export const refreshStep: DeriveStep = {
  name: "refresh",
  apply: (tx, pc) => refreshTouched(tx, pc.touched),
};
