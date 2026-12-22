import { jsonLogger, safeErrorText } from "@closari/service";
import { checkApi } from "./check.ts";
import { type ApiConfig, loadApiConfig } from "./config.ts";
import { type ApiDeps, openApi, SchemaTooOldError } from "./deps.ts";
import { serveApi } from "./serve.ts";
import { StreamHub } from "./stream.ts";

// Before anything starts: a check opens no port, sends nothing and writes nothing.
if (process.argv.includes("--check")) process.exit(await checkApi(process.env, process.argv));

const log = jsonLogger();

/** A start-up failure ends the process with one line and exit code 1, never a stack trace or an error's properties:
 *  viem's full message holds the RPC URL (and with it a provider key), so only operator errors (configuration, an
 *  older schema) print their message and everything else goes through safeErrorText (spec §6.3). */
function refuse(e: unknown): never {
  const known = e instanceof SchemaTooOldError || (e instanceof Error && e.name === "ConfigError");
  const code = (e as { code?: unknown } | null)?.code;
  log("error", known ? "api refused to start" : "api failed to start", {
    error: known ? (e as Error).message : safeErrorText(e),
    // A system error code (EADDRINUSE, ECONNREFUSED) says what went wrong and holds no secret.
    ...(!known && typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? { code } : {}),
  });
  process.exit(1);
}

let cfg: ApiConfig;
let deps: ApiDeps;
let hub: StreamHub;
let server: ReturnType<typeof Bun.serve>;
try {
  cfg = loadApiConfig(process.env);
  deps = await openApi(cfg, { log });
  hub = new StreamHub(deps);
  await hub.start();
  server = serveApi(deps, hub, { hostname: cfg.host, port: cfg.port });
} catch (e) {
  refuse(e);
}
log("info", "api started", { host: cfg.host, port: server.port, chainId: deps.chainId });
for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, async () => {
    log("info", "api stopping", { signal: sig });
    await hub.stop();
    server.stop();
    deps.stop();
    process.exit(0);
  });
