import { createAlerts } from "./alerts.ts";
import { loadConfig } from "./config.ts";
import { safeErrorText, tickHealth } from "./errors.ts";
import { createKeeper } from "./keeper.ts";
import { jsonLogger } from "./log.ts";

const log = jsonLogger();
const cfg = loadConfig(process.env);
const alerts = createAlerts({ log, webhookUrl: cfg.alertWebhookUrl });
const keeper = await createKeeper(cfg, { log, alerts });
log("info", "keeper started", {
  address: keeper.address,
  factory: cfg.factory,
  priceSource: cfg.priceSource,
  delay: cfg.actionDelaySeconds,
});

let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    stopping = true;
    log("info", "keeper stopping", { signal: sig });
  });
}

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
    if (h.alert) alerts.raise("tickFailed", "keeper ticks failing", { error, failures });
  }
  await Bun.sleep(cfg.tickSeconds * 1_000);
}
