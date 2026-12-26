import { createAlerts, jsonLogger, ServiceConfigError, StockMismatchError } from "@closari/service";
import { checkKeeper } from "./check.ts";
import { loadConfig } from "./config.ts";
import { safeErrorText, tickHealth } from "./errors.ts";
import { createKeeper } from "./keeper.ts";

// Before anything starts: a check opens no port, sends nothing and writes nothing.
if (process.argv.includes("--check")) process.exit(await checkKeeper(process.env, process.argv));

const log = jsonLogger();

/** A failed start ends the process with one line and exit code 1, never with the error itself: viem's full message
 *  holds the RPC URL, and with it a provider key. A ConfigError names settings, not their values: it says so in full. */
function refuse(e: unknown): never {
  const known = e instanceof ServiceConfigError || e instanceof StockMismatchError;
  log("error", known ? "keeper refused to start" : "keeper failed to start", {
    error: known ? e.message : safeErrorText(e),
  });
  process.exit(1);
}

async function start() {
  const cfg = loadConfig(process.env);
  const alerts = createAlerts({ log, webhooks: cfg.alertWebhooks });
  return { cfg, alerts, keeper: await createKeeper(cfg, { log, alerts }) };
}

const { cfg, alerts, keeper } = await start().catch(refuse);
log("info", "keeper started", {
  address: keeper.address,
  factory: cfg.factory,
  mockRounds: cfg.mockRounds,
  delay: cfg.actionDelaySeconds,
});

let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    stopping = true;
    log("info", "keeper stopping", { signal: sig });
  });
}

const watchdog = setInterval(() => keeper.watch(), 30_000);
let failures = 0;
while (!stopping) {
  try {
    const r = await keeper.tick();
    failures = tickHealth(failures, true).failures;
    if (r.results.length)
      log("info", "tick", {
        now: r.now,
        block: r.block,
        sent: r.results.filter((x) => x.status === "sent").length,
      });
  } catch (e) {
    const h = tickHealth(failures, false);
    failures = h.failures;
    // safeErrorText, never String(e): viem's full message can hold the RPC URL and its provider key.
    const error = safeErrorText(e);
    log("error", "tick failed", { error, failures });
    if (h.alert) alerts.raise("tickFailed", null, "keeper ticks failing", { error, failures });
  }
  await Bun.sleep(cfg.tickSeconds * 1_000);
}
clearInterval(watchdog);
