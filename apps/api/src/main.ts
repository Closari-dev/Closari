import { jsonLogger } from "@closari/service";
import { createApp } from "./app.ts";
import { loadApiConfig } from "./config.ts";
import { openApi } from "./deps.ts";

const log = jsonLogger();
const cfg = loadApiConfig(process.env);
const deps = await openApi(cfg, { log });
const app = createApp(deps);
const server = Bun.serve({
  hostname: cfg.host,
  port: cfg.port,
  fetch: (req, srv) => app.fetch(req, { peer: srv.requestIP(req)?.address ?? "" }),
});
log("info", "api started", { host: cfg.host, port: server.port, chainId: deps.chainId });
for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, () => {
    log("info", "api stopping", { signal: sig });
    server.stop();
    deps.stop();
    process.exit(0);
  });
