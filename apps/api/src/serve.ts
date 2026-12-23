import { createApp, MAX_BODY_BYTES } from "./app.ts";
import type { ApiDeps } from "./deps.ts";
import { type StreamHub, streamUpgrade } from "./stream.ts";

/** The API's HTTP and WebSocket server: the app, and WS /v1/stream through the hub. */
export function serveApi(deps: ApiDeps, hub: StreamHub, at: { hostname: string; port: number }) {
  const app = createApp(deps);
  return Bun.serve({
    hostname: at.hostname,
    port: at.port,
    // Never Bun's development mode, whatever NODE_ENV says: it answers an uncaught error with an HTML page that
    // holds the error and its stack.
    development: false,
    // The app answers an oversized request itself (app.ts); this stops one that never ends.
    maxRequestBodySize: 4 * MAX_BODY_BYTES,
    async fetch(req, srv) {
      const ws = await streamUpgrade(req, srv, deps, hub);
      if (ws !== null) return ws;
      return app.fetch(req, { peer: srv.requestIP(req)?.address ?? "" });
    },
    websocket: hub.websocket(),
  });
}
