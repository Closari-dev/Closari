import { jsonLogger, type Logger } from "@closari/service";
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  isJsonContentType,
  originValidationResponse,
  readRequestBody,
} from "@modelcontextprotocol/server";
import { ApiClient, type Forward } from "./api/client.ts";
import { fetchFrom } from "./api/source.ts";
import { type ChainReader, chainReaderFor } from "./chain/reader.ts";
import { API_KEY_RE, type McpConfig } from "./config.ts";
import { inCidrs, isIp, normalizeIp } from "./http/cidr.ts";
import { Places, visitorOf } from "./http/places.ts";
import { ApiBreaker } from "./mode.ts";
import { createServer } from "./server.ts";

export const CALLER_HEADER = "x-closari-mcp-caller";
export const MAX_BODY = 262_144;
/** Messages in one request. A client that has more to ask sends more requests. */
export const MAX_MESSAGES = 5;
/** How long a request may take to arrive. */
const BODY_MS = 15_000;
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

/** A refusal in the protocol's own form. */
const refuse = (status: number, code: number, message: string, headers: HeadersInit = {}) =>
  Response.json({ jsonrpc: "2.0", error: { code, message }, id: null }, { status, headers });

/** The request's body, read and parsed once: what is counted here is the very value that the handler then runs. */
async function messagesOf(req: Request): Promise<{ parsed: unknown } | Response> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((done) => {
    timer = setTimeout(() => done("late"), BODY_MS);
  });
  try {
    const read = await Promise.race([readRequestBody(req, MAX_BODY), late]);
    if (read === "late") return refuse(408, -32_000, "The request took too long to arrive.");
    if (read.tooLarge)
      return refuse(413, -32_000, `A request may have at most ${MAX_BODY} bytes.`, {
        connection: "close",
      });
    const parsed: unknown = JSON.parse(read.text);
    if (Array.isArray(parsed) && parsed.length > MAX_MESSAGES)
      return refuse(400, -32_600, `A request may hold at most ${MAX_MESSAGES} messages.`);
    return { parsed };
  } catch {
    return refuse(400, -32_700, "Parse error: the request body is not valid JSON.");
  } finally {
    clearTimeout(timer);
  }
}

/** Spec D17: stateless Streamable HTTP at /mcp, liveness at /healthz, Host and Origin checks, a body cap. D33: one
 *  chain reader for the app, shared by every request (its market and account scans are cached). */
export function createHttpApp(
  cfg: McpConfig,
  o: { log?: Logger; fetch?: typeof fetch; chain?: ChainReader | null; places?: Places } = {},
) {
  const log = o.log ?? jsonLogger((l) => process.stderr.write(`${l}\n`));
  const chain = o.chain !== undefined ? o.chain : chainReaderFor(cfg, log);
  const breaker = new ApiBreaker();
  const places = o.places ?? new Places();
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
    {
      maxRequestBodySize: MAX_BODY,
      // The tools never change while the server runs: there is nothing to subscribe to, and such an answer would never end.
      maxSubscriptions: 0,
      onerror: (e) => log("warn", "mcp http", { error: e.name }),
    },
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
      const leave = places.take(visitorOf(caller.ip));
      if (typeof leave === "string")
        return refuse(
          leave === "visitor" ? 429 : 503,
          -32_000,
          leave === "visitor"
            ? "Too many requests at once from this address. Read the answers first, then ask again."
            : "The server is busy. Ask again in a moment.",
          { "retry-after": "2" },
        );
      req.signal.addEventListener("abort", leave, { once: true });
      try {
        const { method, signal } = req;
        const bare = new Request(req.url, { method, headers, signal });
        // Without a JSON body the handler has its own answer (405 or 415) and reads nothing.
        if (method !== "POST" || !isJsonContentType(req.headers.get("content-type")))
          return places.until(await handler.fetch(bare), leave);
        const body = await messagesOf(req);
        if (body instanceof Response) return places.until(body, leave);
        return places.until(await handler.fetch(bare, { parsedBody: body.parsed }), leave);
      } catch (e) {
        leave();
        throw e;
      }
    },
    close: () => handler.close(),
  };
}
