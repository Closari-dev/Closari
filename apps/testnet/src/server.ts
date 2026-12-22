// The gateway's HTTP side: three routes, the visitor's address, the body limit and the browser's origin rules.
import { inCidrs, rateIdOf, realIpOf } from "@closari/api/client";
import type { RateLimiter } from "@closari/api/limits";
import { type Logger, safeErrorText } from "@closari/service";
import type { TestnetConfig } from "./config.ts";
import { type FaucetReply, faucetError } from "./faucet-reply.ts";
import { handleRpc, type RpcDeps } from "./rpc.ts";
import { readCapped } from "./upstream.ts";

export const BODY_MAX = 65_536;
/** Faucet requests a visitor may make in a minute, paid or not. */
export const FAUCET_PER_MINUTE = 10;

export type FaucetLike = {
  address?: string;
  pay(address: unknown, client: string): Promise<FaucetReply>;
};
export type ServerDeps = {
  cfg: Pick<TestnetConfig, "trustedProxyCidrs" | "siteOrigins">;
  rpc: RpcDeps;
  /** Null while no key is set. */
  faucet: FaucetLike | null;
  limiter: RateLimiter;
  log: Logger;
};

/** The route table. `peer` is the address of the TCP connection. */
export function createHandler(d: ServerDeps): (req: Request, peer: string) => Promise<Response> {
  let warnedNoRealIp = false;
  const clientOf = (req: Request, peer: string): string => {
    const trusted = inCidrs(peer, d.cfg.trustedProxyCidrs);
    const real = trusted ? realIpOf(req) : null;
    if (trusted && !real && !warnedNoRealIp) {
      warnedNoRealIp = true;
      d.log("warn", "the proxy sent no X-Real-IP: its visitors share one limit until it does");
    }
    return rateIdOf(real ?? peer);
  };
  const route = async (req: Request, peer: string): Promise<Response> => {
    const path = new URL(req.url).pathname;
    if (path === "/healthz")
      return req.method === "GET" ? json(200, { ok: true }) : json(405, { error: "GET only" });
    if (path !== "/rpc" && path !== "/faucet") return json(404, { error: "not found" });
    const cors = path === "/rpc" ? OPEN : siteOnly(req, d.cfg.siteOrigins);
    if (!cors) return json(403, faucetError("ORIGIN").body);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (req.method !== "POST") return json(405, { error: "POST only" }, { ...cors, allow: "POST" });
    const client = clientOf(req, peer);
    if (path === "/rpc") {
      const r = await handleRpc(d.rpc, client, await bodyText(req));
      return json(r.status, r.body, { ...cors, ...retry(r.retryAfter) });
    }
    const r = await faucet(d, req, client);
    return json(r.status, r.body, { ...cors, ...retry(r.retryAfter) });
  };
  return async (req, peer) => {
    try {
      return await route(req, peer);
    } catch (e) {
      d.log("error", "request failed", { error: safeErrorText(e) });
      return json(500, { error: "The request failed." });
    }
  };
}

async function faucet(d: ServerDeps, req: Request, client: string): Promise<FaucetReply> {
  const pace = d.limiter.take(client, "faucet", FAUCET_PER_MINUTE, 1);
  if (!pace.ok) return faucetError("TOO_MANY", pace.retryAfter);
  if (!d.faucet) return faucetError("OFF");
  // A page of another site can post plain text without asking the browser. JSON makes the browser ask, and the
  // answer then names only the site's own origins.
  if (!/^application\/json\b/i.test(req.headers.get("content-type") ?? ""))
    return faucetError("BAD_REQUEST");
  const text = await bodyText(req);
  let body: unknown;
  try {
    body = JSON.parse(text ?? "");
  } catch {
    return faucetError("BAD_REQUEST");
  }
  const address =
    typeof body === "object" && body !== null ? (body as { address?: unknown }).address : undefined;
  return d.faucet.pay(address, client);
}

const PREFLIGHT = {
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-expose-headers": "Retry-After",
  "access-control-max-age": "600",
};
/** Wallets and any page may read the test network; there are no cookies and no credentials. */
const OPEN: Record<string, string> = { "access-control-allow-origin": "*", ...PREFLIGHT };

/** The faucet pays per connection, so another site must not be able to spend its visitors' share. A request without
 *  an Origin does not come from a page. Null: refused. */
function siteOnly(req: Request, origins: readonly string[]): Record<string, string> | null {
  const o = req.headers.get("origin");
  if (o === null) return { vary: "Origin" };
  if (!origins.includes(o)) return null;
  return { "access-control-allow-origin": o, vary: "Origin", ...PREFLIGHT };
}

const retry = (s: number | undefined): Record<string, string> =>
  s === undefined ? {} : { "retry-after": String(s) };

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...headers,
    },
  });
}

/** The body as text, or null when it is over the limit, whatever its Content-Length says. */
async function bodyText(req: Request): Promise<string | null> {
  if (Number(req.headers.get("content-length") ?? 0) > BODY_MAX) return null;
  const bytes = await readCapped(req.body, BODY_MAX);
  return bytes === null ? null : new TextDecoder().decode(bytes);
}

export function serveTestnet(d: ServerDeps, at: { hostname: string; port: number }) {
  const handle = createHandler(d);
  return Bun.serve({
    hostname: at.hostname,
    port: at.port,
    // Never Bun's error page: it shows the error and its stack.
    development: false,
    // The handler refuses a body over BODY_MAX itself; this bounds what Bun buffers before that.
    maxRequestBodySize: 2 * BODY_MAX,
    idleTimeout: 30,
    fetch: (req, srv) => handle(req, srv.requestIP(req)?.address ?? ""),
    error: () => json(500, { error: "The request failed." }),
  });
}
