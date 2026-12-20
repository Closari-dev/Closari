import { openDb, refreshPrice1m } from "@closari/db";
import { jsonLogger, safeErrorText, tickHealth } from "@closari/service";
import { loadIndexerConfig } from "./config.ts";
import { migrateOrRefuse, openIndexer, StartupError } from "./indexer.ts";
import { MetaMismatchError, resetChainTables } from "./meta.ts";

const log = jsonLogger();

/** Operator errors (configuration, another deployment's database, a newer schema) end the process with one clear
 *  line and exit code 1, not a stack trace. */
function refuse(e: unknown): never {
  const known = e instanceof StartupError || e instanceof MetaMismatchError;
  log("error", known ? "indexer refused to start" : "indexer failed to start", {
    error: e instanceof Error && (known || e.name === "ConfigError") ? e.message : safeErrorText(e),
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
  const h = openDb(cfg.databaseUrl, { max: 1, app: "closari-indexer-reset" });
  try {
    await migrateOrRefuse(h.sql);
    await resetChainTables(h.sql);
    // The aggregate's source rows are gone: drop what it materialised from them.
    await refreshPrice1m(h.sql, null);
  } catch (e) {
    await h.close().catch(() => {});
    refuse(e);
  }
  await h.close();
  log(
    "info",
    "chain tables reset; restart the indexer with the new FACTORY_ADDRESS and START_BLOCK",
  );
  process.exit(0);
}

const ix = await openIndexer(cfg, { log }).catch(refuse);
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
        .raise("tickFailed", "tickFailed", "warn", "indexer ticks failing", { error, failures })
        .catch(() => {});
  }
  await Bun.sleep(cfg.pollMs);
}
await ix.close();
