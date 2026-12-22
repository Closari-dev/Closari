import { jsonLogger, type Logger } from "@closari/service";
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  originValidationResponse,
} from "@modelcontextprotocol/server";
import { ApiClient, type Forward } from "./api/client.ts";
import { fetchFrom } from "./api/source.ts";
import { type ChainReader, chainReaderFor } from "./chain/reader.ts";
import { API_KEY_RE, type McpConfig } from "./config.ts";
import { inCidrs, isIp, normalizeIp } from "./http/cidr.ts";
import { ApiBreaker } from "./mode.ts";
import { createServer } from "./server.ts";

export const CALLER_HEADER = "x-closari-mcp-caller";
export const MAX_BODY = 262_144;
export type Caller = Forward & { apiKey: string | null };
type Peer = { requestIP(r: Request): { address: string } | null };

const header = (req: Request, name: string) => {
  const v = req.headers.get(name)?.trim();
  return v ? v : null;
};

/** Spec D9: proxy headers count only from a trusted peer. D11: the caller's own cls_ key, when well formed. */
export function callerOf(req: Request, peer: string, cfg: McpConfig): Caller {
  const p = normalizeIp(peer);
  const trusted = inCidrs(p, cfg.trustedProxyCidrs);
  const real = trusted ? header(req, "x-real-ip") : null;
  const fwd = real && isIp(real) ? real : null;
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization")?.trim() ?? "");
  const key = m && API_KEY_RE.test(m[1] as string) ? (m[1] as string) : null;
  return {
    ip: fwd ? normalizeIp(fwd) : p,
    country: trusted ? (header(req, cfg.inHeaders.country)?.toUpperCase() ?? null) : null,
    region: trusted ? (header(req, cfg.inHeaders.region)?.toUpperCase() ?? null) : null,
    asn: trusted ? (header(req, cfg.inHeaders.asn)?.replace(/^AS/i, "") ?? null) : null,
    apiKey: key,
  };
}

export const encodeCaller = (c: Caller) => Buffer.from(JSON.stringify(c)).toString("base64url");
export function decodeCaller(h: string | null): Caller | null {
  if (!h) return null;
  try {
    const c = JSON.parse(Buffer.from(h, "base64url").toString("utf8")) as Caller;
    return typeof c?.ip === "string" ? c : null;
  } catch {
    return null;
  }
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Spec D17: stateless Streamable HTTP at /mcp, liveness at /healthz, Host and Origin checks, a body cap. D33: one
 *  chain reader for the app, shared by every request (its market and account scans are cached). */
export function createHttpApp(
  cfg: McpConfig,
  o: { log?: Logger; fetch?: typeof fetch; chain?: ChainReader | null } = {},
) {
  const log = o.log ?? jsonLogger((l) => process.stderr.write(`${l}\n`));
  const chain = o.chain !== undefined ? o.chain : chainReaderFor(cfg, log);
  const breaker = new ApiBreaker();
  const apiFetch = o.fetch ?? (cfg.apiSource ? fetchFrom(cfg.apiSource) : undefined);
  const handler = createMcpHandler(
    (ctx) => {
      const caller = decodeCaller(ctx.requestInfo?.headers.get(CALLER_HEADER) ?? null);
      if (!caller) throw new Error("caller identity missing");
      const api = new ApiClient({
        baseUrl: cfg.apiUrl,
        timeoutMs: cfg.timeoutMs,
        apiKey: caller.apiKey,
        forward: { ip: caller.ip, country: caller.country, region: caller.region, asn: caller.asn },
        headerNames: cfg.outHeaders,
        fetch: apiFetch,
      });
      return createServer({ api, cfg, log, chain, breaker });
    },
    { maxRequestBodySize: MAX_BODY, onerror: (e) => log("warn", "mcp http", { error: e.name }) },
  );
  return {
    async fetch(req: Request, server: Peer): Promise<Response> {
      const url = new URL(req.url);
      if (url.pathname === "/healthz" && req.method === "GET") return json(200, { ok: true });
      if (url.pathname !== "/mcp") return json(404, { error: "not found" });
      const peer = server.requestIP(req)?.address?.trim();
      if (!peer) return json(400, { error: "no peer address" });
      const rejected =
        hostHeaderValidationResponse(req, cfg.allowedHosts) ??
        (req.headers.has("origin") ? originValidationResponse(req, cfg.allowedOrigins) : undefined);
      if (rejected) return rejected;
      if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY)
        return json(413, { error: "request too large" });
      const caller = callerOf(req, peer, cfg);
      const headers = new Headers(req.headers);
      headers.delete(CALLER_HEADER);
      headers.set(CALLER_HEADER, encodeCaller(caller));
      return handler.fetch(new Request(req, { headers }));
    },
    close: () => handler.close(),
  };
}
