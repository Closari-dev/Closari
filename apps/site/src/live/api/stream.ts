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

export function streamUrl(apiUrl: string): string {
  const u = apiUrl.replace(/\/+$/, "");
  const ws = u.replace(/^http(s?):\/\//i, (_, s: string) => `ws${s}://`);
  return `${ws}/v1/stream`;
}

type Opts = {
  WebSocket?: typeof WebSocket;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
};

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
      const out = [`market:${m.market.toLowerCase()}`];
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

export function createStream(apiUrl: string, opts: Opts = {}): Stream {
  const WS = opts.WebSocket ?? globalThis.WebSocket;
  const setT = opts.setTimeout ?? globalThis.setTimeout.bind(globalThis);
  const clearT = opts.clearTimeout ?? globalThis.clearTimeout.bind(globalThis);
  const url = streamUrl(apiUrl);
  const subs = new Map<string, Set<(m: StreamMessage) => void>>();
  const reorgCbs = new Set<(b: number) => void>();
  const statusCbs = new Set<(s: StreamStatus) => void>();
  let ws: WebSocket | null = null;
  let backoffIdx = 0;
  let reconnectTimer: unknown;
  let heartbeatTimer: unknown;
  let closed = false;

  const emit = (s: StreamStatus) => {
    for (const cb of [...statusCbs]) cb(s);
  };
  const send = (op: "subscribe" | "unsubscribe", channels: string[]) => {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ op, channels }));
  };
  const clearHeartbeat = () => {
    if (heartbeatTimer !== undefined) clearT(heartbeatTimer as ReturnType<typeof setTimeout>);
    heartbeatTimer = undefined;
  };
  const clearReconnect = () => {
    if (reconnectTimer !== undefined) clearT(reconnectTimer as ReturnType<typeof setTimeout>);
    reconnectTimer = undefined;
  };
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

  function dropped(sock: WebSocket) {
    if (sock !== ws) return;
    ws = null;
    sock.onopen = sock.onmessage = sock.onclose = sock.onerror = null;
    clearHeartbeat();
    emit("closed");
    if (closed || subs.size === 0) return;
    const delay = BACKOFF_MS[Math.min(backoffIdx, BACKOFF_MS.length - 1)] as number;
    backoffIdx += 1;
    reconnectTimer = setT(() => {
      reconnectTimer = undefined;
      connect();
    }, delay);
  }

  function connect() {
    if (closed || ws) return;
    const sock = new WS(url);
    ws = sock;
    emit("connecting");
    sock.onopen = () => {
      if (sock !== ws) return;
      backoffIdx = 0;
      emit("open");
      armHeartbeat(sock);
      if (subs.size > 0) send("subscribe", [...subs.keys()]);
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
        if (set) for (const cb of [...set]) cb(msg);
      }
    };
    sock.onclose = () => dropped(sock);
    sock.onerror = () => {};
  }

  function teardownSocket() {
    clearReconnect();
    clearHeartbeat();
    const sock = ws;
    ws = null;
    backoffIdx = 0;
    if (sock) {
      sock.onopen = sock.onmessage = sock.onclose = sock.onerror = null;
      try {
        sock.close();
      } catch {
        // already closed
      }
      emit("closed");
    }
  }

  return {
    subscribe(channel, onMessage) {
      if (closed) return () => {};
      const key = norm(channel);
      let set = subs.get(key);
      const first = !set;
      if (!set) {
        set = new Set();
        subs.set(key, set);
      }
      set.add(onMessage);
      if (!ws && reconnectTimer === undefined) connect();
      else if (first) send("subscribe", [key]);
      return () => {
        const cur = subs.get(key);
        if (!cur?.delete(onMessage) || cur.size > 0) return;
        subs.delete(key);
        send("unsubscribe", [key]);
        if (subs.size === 0) teardownSocket();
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
      closed = true;
      subs.clear();
      teardownSocket();
      emit("closed");
    },
  };
}
