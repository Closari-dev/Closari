import { type Call, mockFetch, type Route } from "./support.ts";

/** A real HTTP API stand-in on a test port (18800–18849), answering from routes. */
export function startStubApi(port: number, routes: Route[]) {
  const m = mockFetch(routes);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(req) {
      const body = req.method === "POST" ? await req.text() : undefined;
      return m.fetch(req.url, { method: req.method, headers: req.headers, body });
    },
  });
  return {
    url: `http://127.0.0.1:${port}`,
    calls: m.calls as Call[],
    stop: () => server.stop(true),
  };
}
