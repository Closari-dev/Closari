import type { StreamMessage } from "./types.ts";

export type StreamStatus = "connecting" | "open" | "closed";
export type Stream = {
  subscribe(channel: string, onMessage: (m: StreamMessage) => void): () => void;
  onReorg(cb: (fromBlock: number) => void): () => void;
  onStatus(cb: (s: StreamStatus) => void): () => void;
  close(): void;
};

export const BACKOFF_MS: readonly number[] = [1000, 2000, 4000, 8000, 16000, 30000];
export const HEARTBEAT_TIMEOUT_MS = 45_000;
// Close code 1008 (too many messages or errors): stay away for at least this long.
export const POLICY_CLOSE_DELAY_MS = 60_000;
// The stream accepts at most 50 channels per connection.
export const MAX_CHANNELS = 50;

export function streamUrl(apiUrl: string): string {
  const u = apiUrl.replace(/\/+$/, "");
  const ws = u.replace(/^http(s?):\/\//i, (_, s: string) => `ws${s}://`);
  return `${ws}/v1/stream`;
}

type Opts = {
  apiKey?: string;
  WebSocket?: typeof WebSocket;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
};

// The channels the API accepts (M5a stream.ts CHANNEL_RE).
const CHANNEL_RE =
  /^(trades|prices):0x[0-9a-fA-F]{40}$|^markets:\d{4}-\d{2}-\d{2}$|^(settlements|pool|status)$/;
export const isChannel = (c: string): boolean => CHANNEL_RE.test(c);

// Market addresses in channel keys are lowercased on both sides.
function norm(channel: string): string {
  const i = channel.indexOf(":");
  return i < 0 ? channel : `${channel.slice(0, i)}:${channel.slice(i + 1).toLowerCase()}`;
}

function routes(m: StreamMessage, live: Iterable<string>): string[] {
  switch (m.type) {
    case "trade":
      return [`trades:${m.market.toLowerCase()}`];
    case "prices":
      return [`prices:${m.market.toLowerCase()}`];
    case "market": {
      // The API sends a market message on its date's markets:<date> channel only (M5a stream.ts
      // channelsOf); the message carries no date, so every markets:* subscriber gets it.
      const out: string[] = [];
      for (const c of live) if (c.startsWith("markets:")) out.push(c);
      return out;
    }
    case "settlement":
      return ["settlements"];
    case "pool":
      return ["pool"];
    case "heartbeat":
      return ["status"];
    default:
      return [];
  }
}

type Rec = { cb: (m: StreamMessage) => void };

export function createStream(apiUrl: string, opts: Opts = {}): Stream {
  const WS = opts.WebSocket ?? globalThis.WebSocket;
  const setT = opts.setTimeout ?? globalThis.setTimeout.bind(globalThis);
  const clearT = opts.clearTimeout ?? globalThis.clearTimeout.bind(globalThis);
  const url = streamUrl(apiUrl);
  const subs = new Map<string, Set<Rec>>();
  const reorgCbs = new Set<(b: number) => void>();
  const statusCbs = new Set<(s: StreamStatus) => void>();
  const pendSub = new Set<string>();
  const pendUnsub = new Set<string>();
  let ws: WebSocket | null = null;
  let backoffIdx = 0;
  let reconnectTimer: unknown;
  let heartbeatTimer: unknown;
  let flushTimer: unknown;
  let closed = false;
  let warnedCap = false;

  const emit = (s: StreamStatus) => {
    for (const cb of [...statusCbs]) cb(s);
  };
  const sendChunks = (op: "subscribe" | "unsubscribe", channels: string[]) => {
    if (ws?.readyState !== 1) return;
    for (let i = 0; i < channels.length; i += MAX_CHANNELS) {
      ws.send(JSON.stringify({ op, channels: channels.slice(i, i + MAX_CHANNELS) }));
    }
  };
  const clearFlush = () => {
    if (flushTimer !== undefined) clearT(flushTimer as ReturnType<typeof setTimeout>);
    flushTimer = undefined;
  };
  const flush = () => {
    clearFlush();
    const un = [...pendUnsub];
    const sb = [...pendSub];
    pendUnsub.clear();
    pendSub.clear();
    if (un.length > 0) sendChunks("unsubscribe", un);
    if (sb.length > 0) sendChunks("subscribe", sb);
  };
  const scheduleFlush = () => {
    if (ws?.readyState !== 1 || flushTimer !== undefined) return;
    flushTimer = setT(flush, 0);
  };
  const clearHeartbeat = () => {
    if (heartbeatTimer !== undefined) clearT(heartbeatTimer as ReturnType<typeof setTimeout>);
    heartbeatTimer = undefined;
  };
  const clearReconnect = () => {
    if (reconnectTimer !== undefined) clearT(reconnectTimer as ReturnType<typeof setTimeout>);
    reconnectTimer = undefined;
  };
  // Doubles as the connect watchdog: armed at connect, re-armed on open and on every message.
  const armHeartbeat = (sock: WebSocket) => {
    clearHeartbeat();
    heartbeatTimer = setT(() => {
      heartbeatTimer = undefined;
      dropped(sock);
      try {
        sock.close();
      } catch {
        // already closed
      }
    }, HEARTBEAT_TIMEOUT_MS);
  };
  const scheduleReconnect = (delay: number) => {
    reconnectTimer = setT(() => {
      reconnectTimer = undefined;
      connect();
    }, delay);
  };
  const nextBackoff = () => {
    const delay = BACKOFF_MS[Math.min(backoffIdx, BACKOFF_MS.length - 1)] as number;
    backoffIdx += 1;
    return delay;
  };

  function dropped(sock: WebSocket, code?: number) {
    if (sock !== ws) return;
    ws = null;
    sock.onopen = sock.onmessage = sock.onclose = sock.onerror = null;
    clearHeartbeat();
    clearFlush();
    pendSub.clear();
    pendUnsub.clear();
    emit("closed");
    if (closed || subs.size === 0) return;
    scheduleReconnect(code === 1008 ? POLICY_CLOSE_DELAY_MS : nextBackoff());
  }

  function connect() {
    if (closed || ws) return;
    let sock: WebSocket;
    try {
      sock = opts.apiKey ? new WS(url, ["closari.v1", `cls.${opts.apiKey}`]) : new WS(url);
    } catch {
      if (!closed && subs.size > 0) scheduleReconnect(nextBackoff());
      emit("connecting");
      emit("closed");
      return;
    }
    ws = sock;
    emit("connecting");
    armHeartbeat(sock);
    sock.onopen = () => {
      if (sock !== ws) return;
      backoffIdx = 0;
      emit("open");
      armHeartbeat(sock);
      clearFlush();
      pendSub.clear();
      pendUnsub.clear();
      if (subs.size > 0) sendChunks("subscribe", [...subs.keys()]);
    };
    sock.onmessage = (ev) => {
      if (sock !== ws) return;
      armHeartbeat(sock);
      let m: unknown;
      try {
        m = JSON.parse(String((ev as MessageEvent).data));
      } catch {
        return;
      }
      if (
        typeof m !== "object" ||
        m === null ||
        typeof (m as { type?: unknown }).type !== "string"
      ) {
        return;
      }
      const msg = m as StreamMessage;
      if (msg.type === "reorg") {
        for (const cb of [...reorgCbs]) cb(msg.fromBlock);
        return;
      }
      if (msg.type === "error") {
        console.warn(msg.code);
        return;
      }
      for (const c of routes(msg, subs.keys())) {
        const set = subs.get(c);
        if (set) for (const rec of [...set]) rec.cb(msg);
      }
    };
    sock.onclose = (ev) => dropped(sock, (ev as CloseEvent | undefined)?.code);
    sock.onerror = () => {};
  }

  function detachSocket(): boolean {
    clearReconnect();
    clearHeartbeat();
    clearFlush();
    pendSub.clear();
    pendUnsub.clear();
    const sock = ws;
    ws = null;
    backoffIdx = 0;
    if (!sock) return false;
    sock.onopen = sock.onmessage = sock.onclose = sock.onerror = null;
    try {
      sock.close();
    } catch {
      // already closed
    }
    return true;
  }

  return {
    subscribe(channel, onMessage) {
      if (closed) return () => {};
      // The API answers each unknown channel with its own BAD_REQUEST error (naming it) and applies the rest of the
      // message; each such message counts towards the error burst that closes the socket (1008). Never sent.
      if (!isChannel(channel)) {
        console.warn("stream: unknown channel refused");
        return () => {};
      }
      const key = norm(channel);
      let set = subs.get(key);
      if (!set) {
        if (subs.size >= MAX_CHANNELS) {
          if (!warnedCap) {
            warnedCap = true;
            console.warn(`stream: more than ${MAX_CHANNELS} channels refused`);
          }
          return () => {};
        }
        set = new Set();
        subs.set(key, set);
        if (!pendUnsub.delete(key)) pendSub.add(key);
      }
      const rec: Rec = { cb: onMessage };
      set.add(rec);
      if (!ws && reconnectTimer === undefined) connect();
      else scheduleFlush();
      return () => {
        const cur = subs.get(key);
        if (!cur?.delete(rec) || cur.size > 0) return;
        subs.delete(key);
        if (!pendSub.delete(key)) pendUnsub.add(key);
        if (subs.size === 0) {
          flush();
          if (detachSocket()) emit("closed");
        } else scheduleFlush();
      };
    },
    onReorg(cb) {
      reorgCbs.add(cb);
      return () => reorgCbs.delete(cb);
    },
    onStatus(cb) {
      statusCbs.add(cb);
      return () => statusCbs.delete(cb);
    },
    close() {
      if (closed) return;
      closed = true;
      subs.clear();
      detachSocket();
      emit("closed");
      statusCbs.clear();
      reorgCbs.clear();
    },
  };
}

/**
 * Watches the socket's status: true when it opens again after it had been open and dropped. Messages
 * sent while it was down (a reorg among them) are lost, so the caller reloads as on a reorg.
 */
export function reopenWatch(): (s: StreamStatus) => boolean {
  let wasOpen = false;
  let dropped = false;
  return (s) => {
    if (s !== "open") {
      if (wasOpen) dropped = true;
      return false;
    }
    const reopened = dropped;
    wasOpen = true;
    dropped = false;
    return reopened;
  };
}
