import { ApiClient, type ClientOptions } from "../src/api/client.ts";
import type { Meta } from "../src/api/types.ts";
import { DEFAULT_HEADERS } from "../src/config.ts";

export const META: Meta = { apiVersion: "1", chainId: 31337, indexedBlock: 120, headBlock: 121 };
export const env = <T>(data: T, extra: Record<string, unknown> = {}) => ({
  data,
  meta: META,
  ...extra,
});

export type Route = {
  method: "GET" | "POST";
  path: string; // pathname only, e.g. /v1/markets
  status?: number;
  body?: unknown; // JSON body; a string is sent as-is (non-JSON tests)
  headers?: Record<string, string>;
  times?: number; // answer this many times, then fall through (retry tests)
  throws?: "network" | "timeout";
};
export type Call = { method: string; url: URL; body: unknown; headers: Headers };

/** A fetch stand-in: matches method and pathname in order, and records every call. */
export function mockFetch(routes: Route[]) {
  const calls: Call[] = [];
  const used = new Map<Route, number>();
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const method = init?.method ?? "GET";
    const raw = typeof init?.body === "string" ? init.body : undefined;
    let body: unknown;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      body = raw;
    }
    calls.push({ method, url, body, headers: new Headers(init?.headers) });
    const r = routes.find(
      (x) =>
        x.method === method &&
        x.path === url.pathname &&
        (x.times === undefined || (used.get(x) ?? 0) < x.times),
    );
    if (!r)
      return new Response(
        JSON.stringify({
          error: { code: "NOT_FOUND", message: "Nothing was found for this request." },
        }),
        { status: 404, headers: { "content-type": "application/json" } },
      );
    used.set(r, (used.get(r) ?? 0) + 1);
    if (r.throws === "network")
      throw new TypeError("fetch failed: connect ECONNREFUSED http://10.9.9.9:18620");
    if (r.throws === "timeout") throw new DOMException("The operation timed out.", "TimeoutError");
    const text = typeof r.body === "string" ? r.body : JSON.stringify(r.body ?? {});
    return new Response(text, {
      status: r.status ?? 200,
      headers: { "content-type": "application/json", ...r.headers },
    });
  };
  return { fetch: impl as unknown as typeof fetch, calls };
}

export function apiWith(routes: Route[], opts: Partial<ClientOptions> = {}) {
  const m = mockFetch(routes);
  const api = new ApiClient({
    baseUrl: "http://api.test",
    timeoutMs: 1_000,
    headerNames: DEFAULT_HEADERS,
    retryDelayMs: 0,
    fetch: m.fetch,
    ...opts,
  });
  return { api, calls: m.calls };
}
