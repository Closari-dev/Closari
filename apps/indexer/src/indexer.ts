import { proof } from "@closari/core";
import { alertStore, migrate, openDb, type Sql, schema, setState } from "@closari/db";
import {
  AlertBook,
  buildId,
  connectRead,
  createAlerts,
  createHeartbeat,
  discoverAll,
  headsOf,
  jsonLogger,
  LIVE_CHAIN_ID,
  type Logger,
  LogPager,
  launchViews,
  probeArchive,
  type ReadClients,
  RealClock,
  rawGetLogs,
  resolveStocks,
  StockMismatchError,
  safeErrorText,
} from "@closari/service";
import { eq } from "drizzle-orm";
import { getAddress } from "viem";
import { markAggregateDue } from "./aggregate.ts";
import type { IndexerConfig } from "./config.ts";
import { type IndexerCtx, MONITOR_PARTS } from "./context.ts";
import { LogDecodeError } from "./decode.ts";
import { installDerived } from "./derived/install.ts";
import { coreAddresses, logFilters, marketFilter } from "./events.ts";
import { ingestPage } from "./ingest.ts";
import { loadKnown } from "./known.ts";
import { checkMeta, getCursor, isHalted } from "./meta.ts";
import { chainTimeJob } from "./monitor/chain-time.ts";
import { rpcMonitorChain } from "./monitor/data.ts";
import { monitorJobs, startMonitor } from "./monitor/monitor.ts";
import { multipliersJob } from "./monitor/multipliers.ts";
import { nextListingJob } from "./monitor/next-listing.ts";
import { pausesJob } from "./monitor/pauses.ts";
import { stockTouchesJob } from "./monitor/stock-touches.ts";
import { requeueCapped } from "./proofs/job.ts";
import { chainReader, type Reader } from "./reader.ts";
import { assetsOf, TickerBook } from "./tickers.ts";

export type TickReport = {
  head: bigint;
  target: bigint;
  cursor: bigint;
  pages: number;
  events: number;
  halted: boolean;
};
export type Indexer = {
  ctx: IndexerCtx;
  tick(): Promise<TickReport>;
  /** Starts the monitor on its own timer (spec §7); the returned function stops it and waits for a run in flight. */
  startMonitor(): () => Promise<void>;
  close(): Promise<void>;
};

export const MAX_PAGES_PER_TICK = 50;
export const JOB_FAIL_ALERT = 3;

/** A start-up refusal that is the operator's to fix (not a crash): logged plainly, exit code 1. */
export class StartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StartupError";
  }
}

/** Whether one of the RPCs serves historical state (bundles verified at level 3, M8 D32): RPC_ARCHIVE when set, else
 *  the probe, retried with backoff (a probe that throws could not tell). On the live chain an undecided probe, or a probe
 *  that answers "not archive", refuses to start unless RPC_ARCHIVE=false is set, since running without level 3 there
 *  would go unnoticed; elsewhere an undecided probe falls back to false with a warning.
 *  The decision and its source are logged. */
export async function decideArchive(o: {
  override: boolean | undefined;
  chainId: number;
  probe: () => Promise<boolean>;
  log: Logger;
  attempts?: number;
  delayMs?: number;
}): Promise<boolean> {
  if (o.override !== undefined) {
    o.log("info", "archive RPC decided", { archive: o.override, source: "RPC_ARCHIVE" });
    return o.override;
  }
  const attempts = o.attempts ?? 5;
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    let archive: boolean;
    try {
      archive = await o.probe();
    } catch (e) {
      last = e;
      o.log("warn", "archive probe failed", { attempt: i + 1, error: safeErrorText(e) });
      if (i + 1 < attempts) await Bun.sleep((o.delayMs ?? 1_000) * 2 ** i);
      continue;
    }
    // M8 D32: the live chain is verified at level 3, which needs historical state. Running without it is the operator's
    // explicit choice (RPC_ARCHIVE=false), never a silent default.
    if (!archive && o.chainId === LIVE_CHAIN_ID) {
      o.log("error", "archive RPC refused", {
        archive,
        source: "probe",
        attempt: i + 1,
        chainId: o.chainId,
        fix: "use an archive RPC or set RPC_ARCHIVE=false",
      });
      throw new StartupError(
        "the RPC does not serve historical state, which the live chain needs for level-3 settlement checks; use an archive RPC, or set RPC_ARCHIVE=false to run at level 2",
      );
    }
    o.log("info", "archive RPC decided", { archive, source: "probe", attempt: i + 1 });
    return archive;
  }
  if (o.chainId === LIVE_CHAIN_ID)
    throw new StartupError(
      `could not tell whether the RPC serves historical state (${safeErrorText(last)}); set RPC_ARCHIVE=true or false`,
    );
  o.log("warn", "archive RPC decided", {
    archive: false,
    source: "fallback",
    error: safeErrorText(last),
  });
  return false;
}

/** After the initial catch-up: no AssetSet at all means START_BLOCK is after the asset setup (spec §6.2). */
export async function firstCatchUpChecks(ix: IndexerCtx): Promise<void> {
  const [r] = await ix.sql<
    { n: number }[]
  >`select count(*)::int as n from config_events where kind = 'AssetSet'`;
  if ((r?.n ?? 0) === 0)
    await ix.alerts.raise(
      "noAssets",
      "noAssets",
      "no AssetSet seen since START_BLOCK: the token list is empty",
    );
  else await ix.alerts.clear("noAssets");
}

/** `migrate()` refuses a database that is ahead of this build; say so plainly instead of a stack trace. */
export async function migrateOrRefuse(sql: Sql): Promise<void> {
  try {
    await migrate(sql);
  } catch (e) {
    const m = e instanceof Error ? e.message : "";
    if (/that this build does not know|is recorded as .* but the journal has/.test(m))
      throw new StartupError(
        `the database schema is not this build's (${m.replace(/^migrate: /, "")}); deploy the matching indexer build`,
      );
    throw e;
  }
}

export async function openIndexer(
  cfg: IndexerConfig,
  deps: {
    log?: Logger;
    fetch?: typeof fetch;
    reader?: Reader;
    clients?: ReadClients;
    evidence?: proof.ChainReader;
  } = {},
): Promise<Indexer> {
  const log = deps.log ?? jsonLogger();
  const h = openDb(cfg.databaseUrl, { max: 8, app: "closari-indexer" });
  try {
    await migrateOrRefuse(h.sql);
    const rc = deps.clients ?? (await connectRead(cfg));
    const contracts = await discoverAll(rc.client, cfg.factory);
    await checkMeta(h.db, {
      chainId: rc.chainId,
      factory: getAddress(cfg.factory),
      startBlock: cfg.startBlock,
      contracts: Object.fromEntries(
        Object.entries(contracts).map(([k, v]) => [k, v === null ? null : getAddress(v)]),
      ),
    });
    await setState(h.sql, "launchDate", cfg.launchDate ?? null);
    await setState(h.sql, "indexer.build", buildId());
    const sink = createAlerts({ log, webhooks: cfg.alertWebhooks, fetch: deps.fetch });
    const alerts = new AlertBook(sink, alertStore(h.sql), "indexer", log);
    // What core and the database call a stock has to be that stock on the chain.
    const named = await h.db
      .select({ address: schema.assets.token, ticker: schema.assets.ticker })
      .from(schema.assets)
      .where(eq(schema.assets.listed, true));
    const core = launchViews();
    if (rc.chainId === LIVE_CHAIN_ID)
      await resolveStocks(rc.client, rc.chainId, contracts.allowList, [...named, ...core]).catch(
        (e) => {
          throw e instanceof StockMismatchError ? new StartupError(e.message) : e;
        },
      );
    const reader = deps.reader ?? chainReader(rc.client, contracts, log);
    const archive = await decideArchive({
      override: cfg.rpcArchive,
      chainId: rc.chainId,
      probe: () => probeArchive(rc.client, cfg.startBlock),
      log,
    });
    // A recovered archive RPC retries the days whose rebuilds were capped (proofs/job.ts).
    if (archive) {
      const requeued = await requeueCapped(h.sql);
      if (requeued > 0) log("info", "capped settlement records queued again", { days: requeued });
    }
    const ctx: IndexerCtx = {
      cfg,
      db: h.db,
      sql: h.sql,
      chainId: rc.chainId,
      contracts,
      reader,
      evidence: deps.evidence ?? proof.viemChainReader(rc.client, archive),
      archive,
      known: await loadKnown(h.db, coreAddresses(contracts)),
      tickers: await TickerBook.load(h.db, {
        chainId: rc.chainId,
        config: assetsOf(rc.chainId, cfg.assetsConfig),
        symbol: (t) => reader.symbol(t),
        description: (f) => reader.description(f),
        stockToken: (t) => reader.stockToken(t),
      }),
      log,
      alerts,
      beat: createHeartbeat({
        url: cfg.heartbeatUrl,
        parts: MONITOR_PARTS,
        log,
        fetch: deps.fetch,
      }),
      derive: [],
      beforeIngest: [],
      jobs: [],
      recentTrades: new Set(),
      heads: { primary: 0n, secondary: null },
    };
    const pager = new LogPager({
      getLogs: rawGetLogs(rc.client),
      filters: logFilters(contracts),
      // tick() reads the set again for each page: a page before this one can have listed a market.
      follow: (logs) => [marketFilter(contracts, ctx.known.markets.keys(), logs)],
      maxAddresses: cfg.logAddressesMax,
      initialSpan: cfg.logSpanInitial,
      maxSpan: cfg.logSpanMax,
      log,
      onUnpageable: (block, n) => {
        if (n >= 3)
          void alerts.raise(
            "logsUnpageable",
            "logsUnpageable",
            "eth_getLogs fails for a single block",
            { block, attempts: n },
          );
      },
    });
    installDerived(ctx);
    const chain = rpcMonitorChain(rc.client, contracts, headsOf(rc), rc.chainId);
    const urls = [cfg.rpcUrl, ...(cfg.rpcUrl2 ? [cfg.rpcUrl2] : [])];
    const monitor = [
      ...monitorJobs(chain, cfg.monitorEveryMs),
      nextListingJob(chain),
      pausesJob(chain),
      multipliersJob(chain),
      stockTouchesJob(chain),
      chainTimeJob(rc, new RealClock({ urls })),
    ];
    const built = buildIndexer(ctx, pager, rc, h.sql, () => h.close());
    built.startMonitor = () => startMonitor(ctx, monitor);
    return built;
  } catch (e) {
    await h.close().catch(() => {});
    throw e;
  }
}

export function buildIndexer(
  ctx: IndexerCtx,
  pager: LogPager,
  rc: ReadClients,
  sql: Sql,
  close: () => Promise<void>,
): Indexer {
  let caughtUp = false;
  const heads = headsOf(rc);
  const runs = new Map<string, { last: number; failures: number }>();
  const runJobs = async () => {
    const now = Date.now();
    for (const j of ctx.jobs) {
      const r = runs.get(j.name) ?? { last: 0, failures: 0 };
      if (now - r.last < j.everyMs) continue;
      r.last = now;
      try {
        await j.run(ctx);
        r.failures = 0;
        await ctx.alerts.clear(`jobFailed:${j.name}`);
      } catch (e) {
        r.failures += 1;
        ctx.log("error", "job failed", {
          job: j.name,
          error: safeErrorText(e),
          failures: r.failures,
        });
        if (r.failures >= JOB_FAIL_ALERT)
          await ctx.alerts.raise(
            "jobFailed",
            `jobFailed:${j.name}`,
            "a periodic indexer job keeps failing",
            { job: j.name, error: safeErrorText(e) },
          );
      }
      runs.set(j.name, r);
    }
  };
  return {
    ctx,
    close,
    startMonitor: () => async () => {},
    async tick() {
      // cacheTime 0: viem otherwise serves the head cached for a polling interval, and a tick must see the latest.
      ctx.heads = await heads();
      const { primary: head, secondary } = ctx.heads;
      await setState(sql, "indexer.heads", {
        primary: Number(head),
        secondary: secondary === null ? null : Number(secondary),
        at: Math.floor(Date.now() / 1_000),
      });
      const target = head - BigInt(ctx.cfg.confirmations);
      if (await isHalted(sql)) {
        const c = await getCursor(ctx.db);
        return {
          head,
          target,
          cursor: c?.block ?? ctx.cfg.startBlock - 1n,
          pages: 0,
          events: 0,
          halted: true,
        };
      }
      let skip = false;
      for (const step of ctx.beforeIngest) if ((await step(ctx)) === "skip") skip = true;
      if (await isHalted(sql)) {
        const c = await getCursor(ctx.db);
        return {
          head,
          target,
          cursor: c?.block ?? ctx.cfg.startBlock - 1n,
          pages: 0,
          events: 0,
          halted: true,
        };
      }
      let cursor = (await getCursor(ctx.db))?.block ?? ctx.cfg.startBlock - 1n;
      if (skip) return { head, target, cursor, pages: 0, events: 0, halted: false };
      let pages = 0;
      let events = 0;
      while (cursor < target && pages < MAX_PAGES_PER_TICK) {
        const page = await pager.page(cursor + 1n, target);
        let r: Awaited<ReturnType<typeof ingestPage>>;
        try {
          r = await ingestPage(ctx, page);
        } catch (e) {
          if (e instanceof LogDecodeError)
            await ctx.alerts.raise("logDecodeFailed", "logDecodeFailed", e.message, {
              address: e.address,
              block: e.block,
              logIndex: e.logIndex,
            });
          throw e;
        }
        // The alert rows were committed with the page; only the log line and the webhook are left.
        for (const f of r.findings) ctx.alerts.sink.raiseKey(f.code, f.key, f.msg, f.detail);
        cursor = page.to;
        pages += 1;
        events += r.events;
      }
      if (cursor >= target && !caughtUp) {
        caughtUp = true;
        await firstCatchUpChecks(ctx);
        // A backfill writes far behind the aggregate's refresh policy: rebuild it once the initial catch-up is done.
        await markAggregateDue(ctx.db, 0);
      }
      await runJobs();
      return { head, target, cursor, pages, events, halted: false };
    },
  };
}
