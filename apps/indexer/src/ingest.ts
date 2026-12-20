import { CHANNEL, encodeNotify, schema, upsertAlertIn } from "@closari/db";
import { mapLimit, type Page } from "@closari/service";
import { sql as dsql } from "drizzle-orm";
import type { Hex } from "viem";
import { type Finding, type IndexerCtx, newTouched, type PageCtx } from "./context.ts";
import { decodeLogs } from "./decode.ts";
import { handlerFor } from "./handlers/index.ts";
import { reloadKnownState } from "./known.ts";
import { setCursor } from "./meta.ts";
import { memoReader } from "./reader.ts";

export type IngestResult = {
  from: bigint;
  to: bigint;
  events: number;
  dropped: number;
  findings: Finding[];
};

/** Spec §6.1 steps 3–4: decode, read headers, do every RPC read, then one transaction for the rows, the derived
 *  data, the findings (as alert rows), the block hashes, the cursor and the NOTIFY payloads. A failure leaves the
 *  cursor where it was and the in-memory market set and ticker book as the database has them. */
export async function ingestPage(ix: IndexerCtx, page: Page): Promise<IngestResult> {
  try {
    return await ingest(ix, page);
  } catch (e) {
    // The page may have taught the decoder markets and tickers whose rows were rolled back.
    await reloadKnownState(ix).catch((re) =>
      ix.log("warn", "reloading the market set failed", {
        error: re instanceof Error ? re.name : "unknown",
      }),
    );
    throw e;
  }
}

async function ingest(ix: IndexerCtx, page: Page): Promise<IngestResult> {
  const { events, dropped } = decodeLogs(page.logs, ix.known);
  if (dropped > 0)
    ix.log("debug", "logs dropped (unknown emitter, or not that emitter's event)", {
      count: dropped,
      from: page.from,
      to: page.to,
    });
  const reader = memoReader(ix.reader);
  const blocks = [...new Set([...events.map((e) => e.block), Number(page.to)])].sort(
    (a, b) => a - b,
  );
  const headers = new Map(
    await mapLimit(
      blocks,
      ix.cfg.rpcConcurrency,
      async (b) => [b, await reader.block(BigInt(b))] as const,
    ),
  );
  for (const e of events)
    if (headers.get(e.block)?.hash !== e.blockHash)
      throw new Error(`block ${e.block} changed during the page`);
  const pc: PageCtx = {
    ix,
    reader,
    headers,
    touched: newTouched(),
    notes: [],
    findings: [],
    pageOwners: new Map(),
    pageBuilders: new Map(),
    pageDistributed: new Set(),
    claimables: new Map(),
    builderFlags: new Map(),
  };
  for (const e of events) await handlerFor(e).prefetch?.(e, pc);
  for (const step of ix.derive) await step.prefetch?.(pc, events);
  await ix.db.transaction(async (tx) => {
    const rows = [...headers].map(([number, h]) => ({
      number,
      hash: h.hash,
      ts: new Date(h.timestamp * 1_000),
    }));
    if (rows.length)
      await tx
        .insert(schema.blockHashes)
        .values(rows)
        .onConflictDoUpdate({
          target: schema.blockHashes.number,
          set: { hash: dsql`excluded.hash`, ts: dsql`excluded.ts` },
        });
    for (const e of events) await handlerFor(e).apply(e, pc, tx);
    for (const step of ix.derive) await step.apply(tx, pc, events);
    // Findings are committed with the page: a crash after the commit cannot lose them.
    for (const f of pc.findings)
      await upsertAlertIn(tx, {
        key: f.key,
        code: f.code,
        severity: f.severity,
        source: "indexer",
        msg: f.msg,
        detail: f.detail ?? {},
      });
    const end = headers.get(Number(page.to)) as { hash: Hex };
    await setCursor(tx, page.to, end.hash);
    for (const n of pc.notes)
      await tx.execute(dsql`select pg_notify(${CHANNEL}, ${encodeNotify(n)})`);
  });
  return { from: page.from, to: page.to, events: events.length, dropped, findings: pc.findings };
}
