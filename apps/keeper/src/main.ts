import { loadConfig } from "./config.ts";
import { createKeeper } from "./keeper.ts";
import { jsonLogger } from "./log.ts";

const log = jsonLogger();
const cfg = loadConfig(process.env);
const keeper = await createKeeper(cfg, { log });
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

while (!stopping) {
  try {
    const r = await keeper.tick();
    if (r.results.length)
      log("info", "tick", {
        now: r.now,
        block: r.block,
        sent: r.results.filter((x) => x.status === "sent").length,
      });
  } catch (e) {
    log("error", "tick failed", { error: String(e) });
  }
  await Bun.sleep(cfg.tickSeconds * 1_000);
}
