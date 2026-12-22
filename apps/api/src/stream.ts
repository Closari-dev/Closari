/**
 * WS /v1/stream (spec §8.5), fed by one Postgres LISTEN connection.
 *
 * API key: `Authorization: Bearer cls_...`, or, for a browser (which cannot set headers), the subprotocol list
 * `["closari.v1", "cls.<key>"]` (header `Sec-WebSocket-Protocol: closari.v1, cls.<key>`). The server echoes the fixed
 * subprotocol `closari.v1` and never the key; the key is never logged.
 */
import { calendar } from "@closari/core";
import { CHANNEL, type Listener, type StreamMessage } from "@closari/db";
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
import { hashKey, KEY_PATTERN } from "./keys.ts";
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
  /** Messages waiting or running. */
  depth?: number;
  /** Times of recent error replies (for the burst close). */
  errAt?: number[];
  /** Terminated for backpressure: nothing more is sent. */
  dead?: boolean;
};
export const STREAM_LIMITS = {
  /** Connections per client IP (IPv6 by /64) without a key. */
  perIp: 3,
  perKey: 10,
  /** Every connection of one client IP, keyed or not. */
  perClient: 20,
  maxConnections: 2_000,
  maxPending: 200,
  subsPerConn: 50,
  backpressureBytes: 262_144,
  heartbeatMs: 15_000,
  /** Messages waiting on one connection. */
  queueDepth: 16,
  /** Error replies within `errorWindowMs` after which the connection is closed. */
  errorBurst: 20,
  errorWindowMs: 60_000,
  /** The indexer's REORG_WINDOW: a gap after a lost LISTEN connection is announced as a reorg this far back. */
  reorgWindow: 64,
  pingMs: 30_000,
  pingTimeoutMs: 60_000,
  /** In the opening minute of an outage a LISTEN is tried this often; one unanswered when the next is due is cut. */
  relistenMs: 1_500,
  relistenQuickMs: 60_000,
  /** After that minute (and at start): time enough for a database that is up but slow to answer. */
  relistenSlowMs: 15_000,
  stopTimeoutMs: 2_000,
  /** A market's day is read from the database; past this the message is dropped rather than stall the chain. */
  dateTimeoutMs: 3_000,
  /** A gap is announced at most this often; one asked for sooner is sent when the interval ends (never dropped). */
  gapEveryMs: 5_000,
};
/** The capacity warning rises above this share of maxConnections and clears below the lower one. */
const CAP_HIGH = 0.8;
const CAP_LOW = 0.7;
/** Retry-After of a refused connection. */
export const REFUSED_RETRY_S = 30;
/** A client message is a short JSON object: 50 channel names are under 3 KB. */
export const MAX_MESSAGE_BYTES = 8_192;
export const SUBPROTOCOL = "closari.v1";
const DATES_MAX = 10_000;
type Out =
  | StreamMessage
  | { type: "heartbeat"; indexedBlock: number | null; headBlock: number | null }
  | { type: "error"; code: ApiCode; message: string; channel?: string };

const CHANNEL_RE =
  /^(trades|prices):0x[0-9a-fA-F]{40}$|^markets:\d{4}-\d{2}-\d{2}$|^(settlements|pool|status)$/;
export const isChannel = (c: string) => CHANNEL_RE.test(c);
const norm = (c: string) =>
  c.startsWith("trades:") || c.startsWith("prices:") ? c.toLowerCase() : c;
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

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
const sum = (a: Map<string, number>, b: Map<string, number>, k: string) =>
  (a.get(k) ?? 0) + (b.get(k) ?? 0);

/** A valid notification payload, or null (garbage, an unknown type, a missing or malformed field). */
export function parseNotify(p: string): StreamMessage | { type: "ping" } | null {
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(p);
  } catch {
    return null;
  }
  if (typeof m !== "object" || m === null) return null;
  switch (m.type) {
    case "ping":
    case "settlement":
    case "pool":
      return m as never;
    case "trade":
    case "prices":
    case "market":
      return typeof m.market === "string" && ADDR_RE.test(m.market) ? (m as never) : null;
    case "reorg":
      return typeof m.fromBlock === "number" ? (m as never) : null;
    default:
      return null;
  }
}

export class StreamHub {
  private readonly conns = new Set<ServerWebSocket<WsData>>();
  // Counts hold one entry per live (or just admitted) client and are removed at zero, so they are bounded by the
  // number of connections, which the limits bound in turn (an LRU eviction would corrupt them).
  private readonly perIp = new Map<string, number>();
  private readonly perKey = new Map<string, number>();
  private readonly perClient = new Map<string, number>();
  private readonly pendingIp = new Map<string, number>();
  private readonly pendingKey = new Map<string, number>();
  private readonly pendingClient = new Map<string, number>();
  private pending = 0;
  private readonly dates = new Lru<string, string>(DATES_MAX);
  private readonly opts: typeof STREAM_LIMITS;
  /** The LISTEN connection, from when it is opened until it is dropped, and whether its LISTEN is in place. */
  private listener: Listener | null = null;
  private listening = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private pinger: ReturnType<typeof setInterval> | undefined;
  private beating = false;
  private chain: Promise<void> = Promise.resolve();
  private lastBlock = 0;
  /** The LISTEN generation: what the connection of an older one still reports is ignored. */
  private gen = 0;
  /** When the latest LISTEN was tried: the next try is timed from it. */
  private triedAt = Number.NEGATIVE_INFINITY;
  private lastGapAt = Number.NEGATIVE_INFINITY;
  /** The lowest fromBlock of the gaps waiting for the end of the interval, and the timer that sends them. */
  private gapFrom: number | null = null;
  private readonly gapWhy = new Set<string>();
  private gapTimer: ReturnType<typeof setTimeout> | undefined;
  /** The wait for the next try of a lost LISTEN. */
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private capAlert = false;
  private lastPing = Date.now();
  /** The LISTEN is lost, and `relisten` is getting it back. */
  private resubscribing = false;
  /** streamListen was raised: the next ping that comes back clears it. */
  private listenAlerted = false;
  private stopped = false;

  constructor(
    private readonly deps: ApiDeps,
    opts: Partial<typeof STREAM_LIMITS> = {},
  ) {
    this.opts = { ...STREAM_LIMITS, ...opts };
  }

  /** One LISTEN connection for the whole process (D5). Rejects when the LISTEN cannot be placed. */
  async start(): Promise<void> {
    await this.subscribe(this.opts.relistenSlowMs);
    this.timer = setInterval(() => {
      this.heartbeat().catch((e) =>
        this.deps.log("warn", "stream heartbeat failed", { error: safeErrorText(e) }),
      );
    }, this.opts.heartbeatMs);
    this.timer.unref?.();
    this.pinger = setInterval(() => {
      this.watchdog().catch((e) =>
        this.deps.log("warn", "stream watchdog failed", { error: safeErrorText(e) }),
      );
    }, this.opts.pingMs);
    this.pinger.unref?.();
  }

  /**
   * One try at a LISTEN, on a new connection. Rejects when it is not in place within `limitMs`, or its connection
   * closed meanwhile, and leaves no connection open then.
   */
  private async subscribe(limitMs: number): Promise<void> {
    const gen = ++this.gen;
    const current = () => gen === this.gen && this.listener !== null;
    this.triedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      this.listener = this.deps.listen({
        onNotify: (p) => {
          if (current()) void this.onNotify(p);
        },
        onClose: (e) => {
          if (current()) this.closed(e);
        },
      });
      await Promise.race([
        this.listener.ready,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("LISTEN timed out")), limitMs);
        }),
      ]);
      if (!current()) throw new Error("the LISTEN connection closed at once");
    } catch (e) {
      if (current()) void this.drop();
      throw e;
    } finally {
      clearTimeout(timer);
    }
    this.listening = true;
    this.lastPing = Date.now(); // the timeout counts from a LISTEN that is in place
  }

  /** Ends the LISTEN connection. Nothing it still reports is heard. */
  private async drop(): Promise<void> {
    const l = this.listener;
    this.listener = null;
    this.listening = false;
    await l?.end().catch(() => {});
  }

  /** The LISTEN connection closed by itself. While it was being opened, that is `subscribe`'s to report. */
  private closed(e: Error): void {
    const lost = this.listening;
    void this.drop();
    if (!lost) return;
    this.deps.log("warn", "the stream's LISTEN connection closed: listening again", {
      error: safeErrorText(e),
    });
    void this.relisten();
  }

  /**
   * Drops the LISTEN connection and listens on a new one: one try after another, until a LISTEN holds or the hub
   * stops. Notifications sent meanwhile are lost, so one gap is announced at the end, counted from the last block
   * heard before the loss (a newer one may arrive before the announcement).
   */
  private async relisten(): Promise<void> {
    if (this.resubscribing || this.stopped) return;
    this.resubscribing = true;
    const since = Date.now();
    const from = this.lastBlock - this.opts.reorgWindow;
    void this.drop();
    while (!this.listening && !this.stopped) {
      const quick = Date.now() - since < this.opts.relistenQuickMs;
      const every = quick ? this.opts.relistenMs : this.opts.relistenSlowMs;
      // Never longer than the interval, also when the computer's clock is set back.
      const wait = Math.min(every, Math.max(0, this.triedAt + every - Date.now()));
      // stop() clears this timer, and the loop ends there.
      await new Promise<void>((next) => {
        this.retryTimer = setTimeout(next, wait);
        this.retryTimer.unref?.();
      });
      await this.subscribe(every).catch((e) => {
        if (!this.stopped)
          this.deps.log("warn", "stream re-listen failed", { error: safeErrorText(e) });
      });
    }
    this.resubscribing = false;
    this.announceGap("the LISTEN connection was re-established", from);
  }

  /**
   * A reorg from `lastBlock - reorgWindow` (or `block` when lower): every client refetches what it holds past that
   * block. At most one per `gapEveryMs`; gaps asked for within the interval are merged (lowest fromBlock) and sent
   * when it ends.
   */
  private announceGap(why: string, block?: number): void {
    if (this.stopped) return;
    const from = Math.max(
      0,
      Math.min(this.lastBlock - this.opts.reorgWindow, block ?? Number.POSITIVE_INFINITY),
    );
    this.gapFrom = this.gapFrom === null ? from : Math.min(this.gapFrom, from);
    this.gapWhy.add(why);
    if (this.gapTimer) return; // a trailing announcement is already due
    const wait = this.lastGapAt + this.opts.gapEveryMs - Date.now();
    if (wait <= 0) {
      this.flushGap();
      return;
    }
    this.gapTimer = setTimeout(() => {
      this.gapTimer = undefined;
      this.flushGap();
    }, wait);
    this.gapTimer.unref?.();
  }

  private flushGap(): void {
    if (this.gapFrom === null || this.stopped) return;
    const fromBlock = this.gapFrom;
    const why = [...this.gapWhy].join("; ");
    this.gapFrom = null;
    this.gapWhy.clear();
    this.lastGapAt = Date.now();
    this.deps.log("warn", `stream notifications may have been missed: ${why}`, { fromBlock });
    this.dispatch({ type: "reorg", fromBlock }).catch(() => {});
  }

  /** One NOTIFY payload. Returns the dispatch (for tests), or null for a payload that is ignored. */
  onNotify(p: string): Promise<void> | null {
    const m = parseNotify(p);
    if (!m) return null;
    if (m.type === "ping") {
      this.lastPing = Date.now();
      if (this.listenAlerted) {
        this.listenAlerted = false;
        Promise.resolve()
          .then(() => this.deps.alerts.clear("streamListen"))
          .catch((e) => this.deps.log("warn", "alert failed", { error: safeErrorText(e) }));
      }
      return null;
    }
    if ("block" in m && typeof m.block === "number")
      this.lastBlock = Math.max(this.lastBlock, m.block);
    return this.dispatch(m).catch((e) =>
      this.deps.log("warn", "stream dispatch failed", { error: safeErrorText(e) }),
    );
  }

  /**
   * Sends a ping through Postgres. When none came back within the timeout the LISTEN is lost: a connection that died
   * in silence is dropped and replaced, and an outage already being handled raises its warning now.
   */
  async watchdog(): Promise<void> {
    if (this.stopped) return;
    if (Date.now() - this.lastPing <= this.opts.pingTimeoutMs) {
      if (this.listening) await this.deps.sql`select pg_notify(${CHANNEL}, ${'{"type":"ping"}'})`;
      return;
    }
    if (this.resubscribing && this.listenAlerted) return;
    const msg = "the stream's LISTEN connection received no ping: listening again";
    this.deps.log("warn", msg);
    this.listenAlerted = true;
    this.deps.alerts
      .raise("streamListen", "streamListen", "warn", msg)
      .catch((e) => this.deps.log("warn", "alert failed", { error: safeErrorText(e) }));
    await this.relisten();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    clearInterval(this.pinger);
    clearTimeout(this.retryTimer);
    clearTimeout(this.gapTimer);
    let t: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.drop(),
      new Promise((r) => {
        t = setTimeout(r, this.opts.stopTimeoutMs);
      }),
    ]);
    clearTimeout(t);
    for (const ws of [...this.conns]) ws.close(1001, "server stopping");
  }

  get size(): number {
    return this.conns.size;
  }

  /**
   * The limit check: the process total, 3 connections per client IP (IPv6 by /64) without a key, 10 per key, and 20
   * per client IP whatever the keys. Slots held between upgrade and open count.
   */
  admit(ip: string, keyHash: string | null): ApiCode | null {
    const id = rateIdOf(ip);
    if (this.pending >= this.opts.maxPending) return "RATE_LIMITED";
    if (this.conns.size + this.pending >= this.opts.maxConnections) return "RATE_LIMITED";
    if (sum(this.perClient, this.pendingClient, id) >= this.opts.perClient) return "RATE_LIMITED";
    if (keyHash)
      return sum(this.perKey, this.pendingKey, keyHash) >= this.opts.perKey ? "RATE_LIMITED" : null;
    return sum(this.perIp, this.pendingIp, id) >= this.opts.perIp ? "RATE_LIMITED" : null;
  }

  /** Holds a slot between admit and open, so concurrent upgrades cannot all pass the check. */
  reserve(ip: string, keyHash: string | null): () => void {
    const id = rateIdOf(ip);
    const [map, k] = keyHash ? [this.pendingKey, keyHash] : [this.pendingIp, id];
    inc(map, k);
    inc(this.pendingClient, id);
    this.pending++;
    this.checkCapacity();
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      dec(map, k);
      dec(this.pendingClient, id);
      this.pending--;
      this.checkCapacity();
    };
  }

  /** A warning above 80 % of maxConnections (open and pending), resolved below 70 %. */
  private checkCapacity(): void {
    const used = this.conns.size + this.pending;
    const max = this.opts.maxConnections;
    const log = (e: unknown) =>
      this.deps.log?.("warn", "alert failed", { error: safeErrorText(e) });
    if (!this.capAlert && used > max * CAP_HIGH) {
      this.capAlert = true;
      const msg = `stream connections at ${used} of ${max}`;
      this.deps.log?.("warn", msg);
      this.deps.alerts?.raise("streamCapacity", "streamCapacity", "warn", msg).catch(log);
    } else if (this.capAlert && used < max * CAP_LOW) {
      this.capAlert = false;
      this.deps.alerts?.clear("streamCapacity").catch(log);
    }
  }

  open(ws: ServerWebSocket<WsData>): void {
    ws.data.release?.();
    if (this.conns.has(ws)) return;
    this.conns.add(ws);
    const { ip, keyHash } = ws.data;
    const id = rateIdOf(ip);
    if (keyHash) inc(this.perKey, keyHash);
    else inc(this.perIp, id);
    inc(this.perClient, id);
    this.checkCapacity();
  }

  /** From Bun's close callback only: the slot of a terminated slow client is freed when the socket is gone. */
  close(ws: ServerWebSocket<WsData>): void {
    if (!this.conns.delete(ws)) return;
    const { ip, keyHash } = ws.data;
    const id = rateIdOf(ip);
    if (keyHash) dec(this.perKey, keyHash);
    else dec(this.perIp, id);
    dec(this.perClient, id);
    this.checkCapacity();
  }

  /** One client message; messages of a connection run one after another, at most `queueDepth` waiting. */
  message(ws: ServerWebSocket<WsData>, raw: string | Buffer): Promise<void> {
    const d = ws.data;
    if ((d.depth ?? 0) >= this.opts.queueDepth) {
      this.error(ws, "RATE_LIMITED");
      ws.close(1008, "RATE_LIMITED");
      return Promise.resolve();
    }
    d.depth = (d.depth ?? 0) + 1;
    const next = (d.queue ?? Promise.resolve()).then(() =>
      this.handle(ws, raw)
        .catch((e) => {
          this.deps.log("warn", "stream message failed", { error: safeErrorText(e) });
        })
        .finally(() => {
          d.depth = (d.depth ?? 1) - 1;
        }),
    );
    d.queue = next;
    return next;
  }

  private async handle(ws: ServerWebSocket<WsData>, raw: string | Buffer): Promise<void> {
    if (ws.data.dead) return;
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
    const listed: unknown[] = Array.isArray(req.channels) ? req.channels : [];
    if (
      (req.op !== "subscribe" && req.op !== "unsubscribe") ||
      listed.length === 0 ||
      listed.some((c) => typeof c !== "string")
    )
      return this.error(ws, "BAD_REQUEST");
    // A message can never name more channels than a connection may hold: refused whole, nothing changes.
    if (listed.length > this.opts.subsPerConn) return this.error(ws, "RATE_LIMITED");
    const channels = listed as string[];
    // Each unknown channel draws its own error (BAD_REQUEST naming it); the known channels of the message still
    // apply. The message counts once towards the error burst.
    const unknown = [...new Set(channels.filter((c) => !isChannel(c)))];
    unknown.forEach((channel, i) => {
      this.error(ws, "BAD_REQUEST", { channel }, i === 0);
    });
    const wanted = channels.filter(isChannel).map(norm);
    if (wanted.length === 0) return;
    if (req.op === "unsubscribe") {
      for (const c of wanted) ws.data.subs.delete(c);
      return;
    }
    // All or nothing: a subscribe whose known channels would pass the limit changes nothing.
    const after = new Set([...ws.data.subs, ...wanted]);
    if (after.size > this.opts.subsPerConn) return this.error(ws, "RATE_LIMITED");
    for (const c of wanted) ws.data.subs.add(c);
  }

  /** An error reply; a connection that draws `errorBurst` of them within `errorWindowMs` is closed. `count`
   *  false sends the reply without counting it (the further replies to one message). */
  private error(
    ws: ServerWebSocket<WsData>,
    code: ApiCode,
    extra: { channel?: string } = {},
    count = true,
  ): void {
    this.send(ws, { type: "error", code, message: ERROR_MESSAGES[code], ...extra });
    if (!count) return;
    const now = Date.now();
    const at = ws.data.errAt ?? [];
    ws.data.errAt = at;
    at.push(now);
    while (at.length && now - (at[0] as number) > this.opts.errorWindowMs) at.shift();
    if (at.length >= this.opts.errorBurst) ws.close(1008, "RATE_LIMITED");
  }

  /** Dispatches are strictly in the order they were asked for: a reorg never overtakes an earlier message. */
  dispatch(m: StreamMessage): Promise<void> {
    const run = this.chain.then(() => this.dispatchNow(m));
    this.chain = run.catch(() => {});
    return run;
  }

  private async dispatchNow(m: StreamMessage): Promise<void> {
    const key = m.type === "market" ? m.market.toLowerCase() : null;
    if (key && !this.dates.get(key)) {
      const q = this.deps.sql<
        { day_id: number }[]
      >`select day_id from markets where address = ${Buffer.from(key.slice(2), "hex")}`.then(
        ([r]) => {
          if (r) this.dates.set(key, calendar.isoOf(r.day_id));
        },
      );
      let t: ReturnType<typeof setTimeout> | undefined;
      let failure: string | null = null;
      try {
        // On a timeout or an error the message has no known day and is dropped (channelsOf gives none): the chain
        // moves on, and clients are told to refetch through a gap reorg.
        await Promise.race([
          q.catch((e) => {
            failure ??= safeErrorText(e);
          }),
          new Promise<void>((r) => {
            t = setTimeout(() => {
              failure ??= "timed out";
              r();
            }, this.opts.dateTimeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(t);
      }
      if (failure !== null && !this.dates.peek(key)) {
        this.deps.log("warn", "stream: a market's day could not be read; the message is dropped", {
          error: failure,
        });
        const block = m.type === "market" && typeof m.block === "number" ? m.block : undefined;
        this.announceGap("a market message was dropped", block);
      }
    }
    const chans = channelsOf(m, (a) => this.dates.peek(a.toLowerCase()) ?? null);
    const s = JSON.stringify(m);
    for (const ws of [...this.conns])
      if (chans === "all" || chans.some((c) => ws.data.subs.has(c))) this.sendRaw(ws, s);
  }

  /** Every 15 s to every connection; a slow read does not overlap the next beat. */
  async heartbeat(): Promise<void> {
    if (this.beating) return;
    this.beating = true;
    try {
      const meta = await this.deps.meta();
      const s = JSON.stringify({
        type: "heartbeat",
        indexedBlock: meta.indexedBlock,
        headBlock: meta.headBlock,
      });
      for (const ws of [...this.conns]) this.sendRaw(ws, s);
    } finally {
      this.beating = false;
    }
  }

  send(ws: ServerWebSocket<WsData>, m: Out): void {
    this.sendRaw(ws, JSON.stringify(m));
  }

  /**
   * A client more than `backpressureBytes` behind is sent STREAM_BACKPRESSURE (queued) and terminated; its slot is
   * freed by Bun's close callback, when the socket is really gone.
   */
  private sendRaw(ws: ServerWebSocket<WsData>, s: string): void {
    if (ws.data.dead) return;
    try {
      if (ws.getBufferedAmount() > this.opts.backpressureBytes) {
        ws.data.dead = true;
        ws.send(
          JSON.stringify({
            type: "error",
            code: "STREAM_BACKPRESSURE",
            message: ERROR_MESSAGES.STREAM_BACKPRESSURE,
          }),
        );
        ws.terminate();
        return;
      }
      ws.send(s);
    } catch (e) {
      this.deps.log("warn", "stream send failed", { error: safeErrorText(e) });
      ws.data.dead = true;
      try {
        ws.terminate();
      } catch {
        // already gone
      }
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

/** The protocols a client offered (`Sec-WebSocket-Protocol`), and the key carried as `cls.<key>`. */
function offered(req: Request): { protocols: string[]; key: string | null } {
  const protocols = (req.headers.get("sec-websocket-protocol") ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const k = protocols.find((p) => p.startsWith("cls."));
  return { protocols, key: k ? k.slice(4) : null };
}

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
  const o = offered(req);
  // A browser cannot set Authorization: the key may travel as the subprotocol `cls.<key>`. A header wins.
  if (client.apiKey === null && o.key !== null)
    client.apiKey = KEY_PATTERN.test(o.key) ? o.key : "invalid";
  try {
    await runGuards(STREAM_PROC, { deps, client: { ...client } });
  } catch (e) {
    return refusal(deps, toApiError(e));
  }
  // The guard accepted the key (or there is none): its hash identifies the caller for the connection limit.
  const keyHash = client.apiKey ? hashKey(client.apiKey) : null;
  const refused = hub.admit(client.ip, keyHash);
  if (refused)
    return refusal(deps, new ApiError(refused, { limit: "stream connections" }, REFUSED_RETRY_S));
  const free = hub.reserve(client.ip, keyHash);
  // open() frees the slot; if the client vanishes before it, the timer frees it anyway.
  const t = setTimeout(free, 10_000);
  t.unref?.();
  const release = () => {
    clearTimeout(t);
    free();
  };
  try {
    const data: WsData = { ip: client.ip, keyHash, subs: new Set<string>(), client, release };
    const headers = o.protocols.includes(SUBPROTOCOL)
      ? { "Sec-WebSocket-Protocol": SUBPROTOCOL }
      : undefined;
    if (server.upgrade(req, { data, ...(headers ? { headers } : {}) })) return undefined;
  } catch {
    // fall through to the refusal
  }
  release();
  return refusal(deps, new ApiError("BAD_REQUEST", { field: "upgrade" }));
}
