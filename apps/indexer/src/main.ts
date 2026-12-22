import { dbErrorText, openDb } from "@closari/db";
import { jsonLogger, safeErrorText, tickHealth } from "@closari/service";
import { refreshDue } from "./aggregate.ts";
import { checkIndexer } from "./check.ts";
import { loadIndexerConfig } from "./config.ts";
import { migrateOrRefuse, openIndexer, StartupError } from "./indexer.ts";
import { MetaMismatchError, resetChainTables } from "./meta.ts";
import { ForkBelowError, resyncFrom } from "./reorg.ts";

// Before anything starts: a check opens no port, sends nothing and writes nothing.
if (process.argv.includes("--check")) process.exit(await checkIndexer(process.env, process.argv));

const log = jsonLogger();

/** Operator errors (configuration, another deployment's database, a newer schema) end the process with one clear
 *  line and exit code 1, not a stack trace. Any other failure is named with its code, such as ECONNREFUSED or 28P01. */
function refuse(e: unknown): never {
  const known = e instanceof StartupError || e instanceof MetaMismatchError;
  log("error", known ? "indexer refused to start" : "indexer failed to start", {
    error: e instanceof Error && (known || e.name === "ConfigError") ? e.message : dbErrorText(e),
  });
  process.exit(1);
}

let cfg: ReturnType<typeof loadIndexerConfig>;
try {
  cfg = loadIndexerConfig(process.env);
} catch (e) {
  refuse(e);
}
const argv = process.argv.slice(2);

if (argv.includes("--reset")) {
  let h: ReturnType<typeof openDb> | undefined;
  try {
    h = openDb(cfg.databaseUrl, { max: 1, app: "closari-indexer-reset" });
    await migrateOrRefuse(h.sql);
    await resetChainTables(h.sql);
    // The aggregate's source rows are gone: drop what it materialised from them.
    if (!(await refreshDue(h.sql, 5)))
      log("info", "price_1m is still being refreshed by Timescale; the next start completes it");
    await h.close();
  } catch (e) {
    await h?.close().catch(() => {});
    refuse(e);
  }
  log(
    "info",
    "chain tables reset; restart the indexer with the new FACTORY_ADDRESS and START_BLOCK",
  );
  process.exit(0);
}

const ix = await openIndexer(cfg, { log }).catch(refuse);

const rf = argv.indexOf("--resync-from");
if (rf >= 0) {
  const block = Number(argv[rf + 1]);
  try {
    await resyncFrom(ix.ctx, block);
  } catch (e) {
    log("error", "resync refused", {
      error: e instanceof RangeError || e instanceof ForkBelowError ? e.message : safeErrorText(e),
    });
    await ix.close();
    process.exit(1);
  }
  log("info", "resynced", { from: block });
}
log("info", "indexer started", {
  chainId: ix.ctx.chainId,
  factory: cfg.factory,
  startBlock: cfg.startBlock,
});

let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, () => {
    stopping = true;
    log("info", "indexer stopping", { signal: sig });
  });

const stopMonitor = ix.startMonitor();
let failures = 0;
while (!stopping) {
  try {
    const r = await ix.tick();
    failures = tickHealth(failures, true).failures;
    if (r.pages)
      log("info", "tick", { cursor: r.cursor, head: r.head, pages: r.pages, events: r.events });
  } catch (e) {
    const h = tickHealth(failures, false);
    failures = h.failures;
    const error = safeErrorText(e);
    log("error", "tick failed", { error, failures });
    if (h.alert)
      await ix.ctx.alerts
        .raise("tickFailed", "tickFailed", "indexer ticks failing", { error, failures })
        .catch(() => {});
  }
  await Bun.sleep(cfg.pollMs);
}
await stopMonitor();
await ix.close();
