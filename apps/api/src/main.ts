import { jsonLogger } from "@closari/service";
import { createApp } from "./app.ts";
import { loadApiConfig } from "./config.ts";
import { openApi } from "./deps.ts";
import { StreamHub, streamUpgrade } from "./stream.ts";

const log = jsonLogger();
const cfg = loadApiConfig(process.env);
const deps = await openApi(cfg, { log });
const app = createApp(deps);
const hub = new StreamHub(deps);
await hub.start();
const server = Bun.serve({
  hostname: cfg.host,
  port: cfg.port,
  async fetch(req, srv) {
    const ws = await streamUpgrade(req, srv, deps, hub);
    if (ws !== null) return ws;
    return app.fetch(req, { peer: srv.requestIP(req)?.address ?? "" });
  },
  websocket: hub.websocket(),
});
log("info", "api started", { host: cfg.host, port: server.port, chainId: deps.chainId });
for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, async () => {
    log("info", "api stopping", { signal: sig });
    await hub.stop();
    server.stop();
    deps.stop();
    process.exit(0);
  });
