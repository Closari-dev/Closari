import { calendar } from "@closari/core";
import { CHANNEL, type StreamMessage } from "@closari/db";
import { safeErrorText } from "@closari/service";
import type { Server, ServerWebSocket } from "bun";
import { type ClientInfo, clientInfo, rateIdOf } from "./client.ts";
import { ERROR_MESSAGES } from "./copy/messages.ts";
import type { ApiDeps } from "./deps.ts";
import {
  type ApiCode,
  ApiError,
  errorBody,
  httpStatus,
  retryAfterOf,
  toApiError,
} from "./errors.ts";
import { hashKey } from "./keys.ts";
import { Lru } from "./lru.ts";
import { type AnyProc, runGuards } from "./procs/registry.ts";

export type WsData = {
  ip: string;
  keyHash: string | null;
  subs: Set<string>;
  /** The caller as the upgrade saw it: each subscribe message is rate limited as this caller. */
  client?: ClientInfo;
  /** Frees the slot held between the upgrade and open(). */
  release?: () => void;
  /** Messages of one connection are handled in order. */
  queue?: Promise<void>;
};
export const STREAM_LIMITS = {
  perIp: 3,
  perKey: 10,
  subsPerConn: 50,
  backpressureBytes: 1_048_576,
  heartbeatMs: 15_000,
};
/** A client message is a short JSON object: 50 channel names are under 3 KB. */
export const MAX_MESSAGE_BYTES = 8_192;
const DATES_MAX = 10_000;
type Out =
  | StreamMessage
  | { type: "heartbeat"; indexedBlock: number | null; headBlock: number | null }
  | { type: "error"; code: ApiCode; message: string };

const CHANNEL_RE =
  /^(trades|prices):0x[0-9a-fA-F]{40}$|^markets:\d{4}-\d{2}-\d{2}$|^(settlements|pool|status)$/;
export const isChannel = (c: string) => CHANNEL_RE.test(c);
const norm = (c: string) =>
  c.startsWith("trades:") || c.startsWith("prices:") ? c.toLowerCase() : c;

/** The channel(s) a server message belongs to; reorg goes to every connection (clients refetch from fromBlock). */
export function channelsOf(
  m: StreamMessage,
  dateOf: (market: string) => string | null,
): string[] | "all" {
  switch (m.type) {
    case "trade":
      return [`trades:${m.market.toLowerCase()}`];
    case "prices":
      return [`prices:${m.market.toLowerCase()}`];
    case "market": {
      const d = dateOf(m.market);
      return d ? [`markets:${d}`] : [];
    }
    case "settlement":
      return ["settlements"];
    case "pool":
      return ["pool"];
    case "reorg":
      return "all";
    default:
      return [];
  }
}

/** The guards see a subscribe message as a cheap read. */
const STREAM_PROC = {
  name: "stream",
  kind: "query",
  method: "GET",
  path: "/stream",
  cls: "read",
  description: "WebSocket stream",
} as unknown as AnyProc;

const inc = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
const dec = (m: Map<string, number>, k: string) => {
  const n = m.get(k) ?? 0;
  if (n <= 1) m.delete(k);
  else m.set(k, n - 1);
};

export class StreamHub {
  private readonly conns = new Set<ServerWebSocket<WsData>>();
  // Counts hold one entry per live (or just admitted) client and are removed at zero, so they are bounded by the
  // number of connections, which the per-IP and per-key limits bound in turn.
  private readonly perIp = new Map<string, number>();
  private readonly perKey = new Map<string, number>();
  private readonly pendingIp = new Map<string, number>();
  private readonly pendingKey = new Map<string, number>();
  private readonly dates = new Lru<string, string>(DATES_MAX);
  private readonly opts: typeof STREAM_LIMITS;
  private unlisten: (() => Promise<void>) | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly deps: ApiDeps,
    opts: Partial<typeof STREAM_LIMITS> = {},
  ) {
    this.opts = { ...STREAM_LIMITS, ...opts };
  }

  /** One LISTEN connection for the whole process (D5). */
  async start(): Promise<void> {
    const sub = await this.deps.sql.listen(CHANNEL, (p) => {
      let m: StreamMessage;
      try {
        m = JSON.parse(p) as StreamMessage;
        if (typeof m !== "object" || m === null || typeof m.type !== "string") return;
      } catch {
        return;
      }
      this.dispatch(m).catch((e) =>
        this.deps.log("warn", "stream dispatch failed", { error: safeErrorText(e) }),
      );
    });
    this.unlisten = () => sub.unlisten();
    this.timer = setInterval(() => {
      this.heartbeat().catch((e) =>
        this.deps.log("warn", "stream heartbeat failed", { error: safeErrorText(e) }),
      );
    }, this.opts.heartbeatMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.unlisten?.();
    this.unlisten = null;
    for (const ws of [...this.conns]) ws.close(1001, "server stopping");
  }

  get size(): number {
    return this.conns.size;
  }

  /** The limit check: 3 connections per client IP (IPv6 by /64) without a key, 10 per key. */
  admit(ip: string, keyHash: string | null): ApiCode | null {
    if (keyHash) {
      const n = (this.perKey.get(keyHash) ?? 0) + (this.pendingKey.get(keyHash) ?? 0);
      return n >= this.opts.perKey ? "RATE_LIMITED" : null;
    }
    const id = rateIdOf(ip);
    const n = (this.perIp.get(id) ?? 0) + (this.pendingIp.get(id) ?? 0);
    return n >= this.opts.perIp ? "RATE_LIMITED" : null;
  }

  /** Holds a slot between admit and open, so concurrent upgrades cannot all pass the check. */
  reserve(ip: string, keyHash: string | null): () => void {
    const [map, k] = keyHash ? [this.pendingKey, keyHash] : [this.pendingIp, rateIdOf(ip)];
    inc(map, k);
    let held = true;
    return () => {
      if (held) dec(map, k);
      held = false;
    };
  }

  open(ws: ServerWebSocket<WsData>): void {
    ws.data.release?.();
    if (this.conns.has(ws)) return;
    this.conns.add(ws);
    const { ip, keyHash } = ws.data;
    if (keyHash) inc(this.perKey, keyHash);
    else inc(this.perIp, rateIdOf(ip));
  }

  close(ws: ServerWebSocket<WsData>): void {
    if (!this.conns.delete(ws)) return;
    const { ip, keyHash } = ws.data;
    if (keyHash) dec(this.perKey, keyHash);
    else dec(this.perIp, rateIdOf(ip));
  }

  /** One client message; messages of a connection run one after another. */
  message(ws: ServerWebSocket<WsData>, raw: string | Buffer): Promise<void> {
    const next = (ws.data.queue ?? Promise.resolve()).then(() =>
      this.handle(ws, raw).catch((e) => {
        this.deps.log("warn", "stream message failed", { error: safeErrorText(e) });
      }),
    );
    ws.data.queue = next;
    return next;
  }

  private async handle(ws: ServerWebSocket<WsData>, raw: string | Buffer): Promise<void> {
    // The rate limit is paid first, like every entry point (a copy of the caller: the guard memoises per object).
    const client = ws.data.client;
    if (client) {
      try {
        await runGuards(STREAM_PROC, { deps: this.deps, client: { ...client } });
      } catch (e) {
        return this.error(ws, toApiError(e).code);
      }
    }
    if (typeof raw !== "string" && raw.byteLength > MAX_MESSAGE_BYTES)
      return this.error(ws, "BAD_REQUEST");
    let req: { op?: string; channels?: unknown };
    try {
      req = JSON.parse(String(raw));
    } catch {
      return this.error(ws, "BAD_REQUEST");
    }
    if (typeof req !== "object" || req === null) return this.error(ws, "BAD_REQUEST");
    const channels = Array.isArray(req.channels)
      ? (req.channels as unknown[]).filter((c): c is string => typeof c === "string")
      : [];
    if (
      (req.op !== "subscribe" && req.op !== "unsubscribe") ||
      channels.length === 0 ||
      channels.length !== (req.channels as unknown[]).length ||
      channels.some((c) => !isChannel(c))
    )
      return this.error(ws, "BAD_REQUEST");
    const wanted = channels.map(norm);
    if (req.op === "unsubscribe") {
      for (const c of wanted) ws.data.subs.delete(c);
      return;
    }
    // All or nothing: a subscribe that would pass the limit changes nothing.
    const after = new Set([...ws.data.subs, ...wanted]);
    if (after.size > this.opts.subsPerConn) return this.error(ws, "RATE_LIMITED");
    for (const c of wanted) ws.data.subs.add(c);
  }

  private error(ws: ServerWebSocket<WsData>, code: ApiCode): void {
    this.send(ws, { type: "error", code, message: ERROR_MESSAGES[code] });
  }

  async dispatch(m: StreamMessage): Promise<void> {
    const key = m.type === "market" ? m.market.toLowerCase() : null;
    if (key && !this.dates.get(key)) {
      const [r] = await this.deps.sql<
        { day_id: number }[]
      >`select day_id from markets where address = ${Buffer.from(key.slice(2), "hex")}`;
      if (r) this.dates.set(key, calendar.isoOf(r.day_id));
    }
    const chans = channelsOf(m, (a) => this.dates.peek(a.toLowerCase()) ?? null);
    for (const ws of [...this.conns])
      if (chans === "all" || chans.some((c) => ws.data.subs.has(c))) this.send(ws, m);
  }

  /** Every 15 s to every connection. */
  async heartbeat(): Promise<void> {
    const meta = await this.deps.meta();
    for (const ws of [...this.conns])
      this.send(ws, {
        type: "heartbeat",
        indexedBlock: meta.indexedBlock,
        headBlock: meta.headBlock,
      });
  }

  send(ws: ServerWebSocket<WsData>, m: Out): void {
    try {
      if (ws.getBufferedAmount() > this.opts.backpressureBytes) {
        ws.send(
          JSON.stringify({
            type: "error",
            code: "STREAM_BACKPRESSURE",
            message: ERROR_MESSAGES.STREAM_BACKPRESSURE,
          }),
        );
        ws.close(1013, "STREAM_BACKPRESSURE");
        this.close(ws);
        return;
      }
      ws.send(JSON.stringify(m));
    } catch (e) {
      this.deps.log("warn", "stream send failed", { error: safeErrorText(e) });
      this.close(ws);
    }
  }

  websocket() {
    return {
      open: (ws: ServerWebSocket<WsData>) => this.open(ws),
      message: (ws: ServerWebSocket<WsData>, msg: string | Buffer) => this.message(ws, msg),
      close: (ws: ServerWebSocket<WsData>) => this.close(ws),
      maxPayloadLength: MAX_MESSAGE_BYTES,
      // Heartbeats flow every 15 s; a client that stays silent for 2 minutes without answering pings is dropped.
      idleTimeout: 120,
    };
  }
}

const refusal = (deps: ApiDeps, e: ApiError): Response => {
  const wait = retryAfterOf(e, deps.now());
  return Response.json(errorBody(e), {
    status: httpStatus(e.code),
    ...(wait === undefined ? {} : { headers: { "Retry-After": String(wait) } }),
  });
};

/**
 * The upgrade path for WS /v1/stream: client identity (D42), the rate limit and the API key (the guards), the
 * connection limits. Returns null when the path is not the stream.
 */
export async function streamUpgrade(
  req: Request,
  server: Server<WsData>,
  deps: ApiDeps,
  hub: StreamHub,
): Promise<Response | undefined | null> {
  if (new URL(req.url).pathname !== "/v1/stream") return null;
  const client = clientInfo(req, server.requestIP(req)?.address ?? "", deps.cfg);
  try {
    await runGuards(STREAM_PROC, { deps, client: { ...client } });
  } catch (e) {
    return refusal(deps, toApiError(e));
  }
  // The guard accepted the key (or there is none): its hash identifies the caller for the connection limit.
  const keyHash = client.apiKey ? hashKey(client.apiKey) : null;
  const refused = hub.admit(client.ip, keyHash);
  if (refused) return refusal(deps, new ApiError(refused, { limit: "stream connections" }, 5));
  const release = hub.reserve(client.ip, keyHash);
  try {
    const data: WsData = { ip: client.ip, keyHash, subs: new Set<string>(), client, release };
    if (server.upgrade(req, { data })) {
      // open() frees the slot; if the client vanishes before it, the slot is freed anyway.
      const t = setTimeout(release, 10_000);
      t.unref?.();
      return undefined;
    }
  } catch {
    // fall through to the refusal
  }
  release();
  return refusal(deps, new ApiError("BAD_REQUEST", { field: "upgrade" }));
}
