import { jsonLogger, ServiceConfigError } from "@closari/service";
import { loadMcpConfig } from "./config.ts";
import { createHttpApp } from "./http.ts";

export function startHttp(env: Record<string, string | undefined> = process.env) {
  const cfg = loadMcpConfig(env, "http");
  const log = jsonLogger((l) => process.stderr.write(`${l}\n`));
  const app = createHttpApp(cfg, { log });
  const server = Bun.serve({
    hostname: cfg.host,
    port: cfg.port,
    idleTimeout: 120,
    fetch: (r, s) => app.fetch(r, s),
  });
  log("info", "mcp http listening", {
    host: cfg.host,
    port: cfg.port,
    mode: cfg.mode,
    chain: cfg.rpcUrl !== null && cfg.factory !== null,
  });
  return {
    server,
    stop: async () => {
      await app.close();
      server.stop(true);
    },
  };
}

if (import.meta.main) {
  try {
    // Only the settings: the API it calls may not be up yet. Changes nothing and listens nowhere.
    if (process.argv.includes("--check")) {
      loadMcpConfig(process.env, "http");
      process.stderr.write("mcp check passed\n");
      process.exit(0);
    }
    const h = startHttp();
    for (const sig of ["SIGINT", "SIGTERM"] as const)
      process.on(sig, () => {
        void h.stop().then(() => process.exit(0));
      });
  } catch (e) {
    process.stderr.write(
      `${e instanceof ServiceConfigError ? e.message : "mcp http failed to start"}\n`,
    );
    process.exit(1);
  }
}
