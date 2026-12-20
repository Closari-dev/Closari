import { beforeEach, describe, expect, test } from "bun:test";
import {
  BACKOFF_MS,
  createStream,
  HEARTBEAT_TIMEOUT_MS,
  POLICY_CLOSE_DELAY_MS,
  reopenWatch,
  streamUrl,
} from "../../src/live/api/stream.ts";
import type { StreamMessage } from "../../src/live/api/types.ts";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  sent: string[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  static throwNext = false;
  constructor(
    readonly url: string,
    readonly protocols?: string[],
  ) {
    if (FakeWebSocket.throwNext) {
      FakeWebSocket.throwNext = false;
      throw new Error("SecurityError");
    }
    FakeWebSocket.instances.push(this);
  }
  send(s: string) {
    this.sent.push(s);
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.();
  }
  serverOpen() {
    this.readyState = 1;
    this.onopen?.();
  }
  serverMessage(o: unknown) {
    this.onmessage?.({ data: typeof o === "string" ? o : JSON.stringify(o) });
  }
  serverDrop(code?: number) {
    this.readyState = 3;
    (this.onclose as ((e?: { code: number }) => void) | null)?.(
      code === undefined ? undefined : { code },
    );
  }
}

let now = 0;
let timers: { id: number; at: number; fn: () => void; ms: number }[] = [];
let nextId = 1;
const fakeSetTimeout = ((fn: () => void, ms: number) => {
  const id = nextId++;
  timers.push({ id, at: now + ms, fn, ms });
  return id;
}) as unknown as typeof setTimeout;
const fakeClearTimeout = ((id: number) => {
  timers = timers.filter((t) => t.id !== id);
}) as unknown as typeof clearTimeout;
function advance(ms: number) {
  const end = now + ms;
  for (;;) {
    const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
    if (!due) break;
    timers = timers.filter((t) => t.id !== due.id);
    now = due.at;
    due.fn();
  }
  now = end;
}
const mk = (apiKey?: string) =>
  createStream("http://h", {
    apiKey,
    WebSocket: FakeWebSocket as unknown as typeof WebSocket,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
  });
const M = "0xAbC0000000000000000000000000000000000001";
const last = () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1] as FakeWebSocket;

beforeEach(() => {
  FakeWebSocket.instances = [];
  FakeWebSocket.throwNext = false;
  timers = [];
  now = 0;
});

describe("stream", () => {
  test("constants and url", () => {
    expect(BACKOFF_MS).toEqual([1000, 2000, 4000, 8000, 16000, 30000]);
    expect(HEARTBEAT_TIMEOUT_MS).toBe(45_000);
    expect(streamUrl("https://h.invalid/api")).toBe("wss://h.invalid/api/v1/stream");
    expect(streamUrl("http://h")).toBe("ws://h/v1/stream");
  });

  test("lazy open, lowercase subscribe on open, routing", () => {
    const s = mk();
    expect(FakeWebSocket.instances).toHaveLength(0);
    const got: StreamMessage[] = [];
    s.subscribe(`prices:${M}`, (m) => got.push(m));
    expect(FakeWebSocket.instances).toHaveLength(1);
    const ws = last();
    expect(ws.url).toBe("ws://h/v1/stream");
    ws.serverOpen();
    expect(ws.sent).toEqual([
      JSON.stringify({ op: "subscribe", channels: [`prices:${M.toLowerCase()}`] }),
    ]);
    ws.serverMessage({ type: "prices", market: M, block: 1, ts: 1, pricesWad: ["1"] });
    ws.serverMessage({
      type: "prices",
      market: "0xabc0000000000000000000000000000000000002",
      block: 1,
      ts: 1,
      pricesWad: ["1"],
    });
    ws.serverMessage("not json");
    ws.serverMessage({ nothing: true });
    expect(got).toHaveLength(1);
  });

  test("market messages reach markets:* channels; heartbeat reaches status", () => {
    const s = mk();
    const a: string[] = [];
    s.subscribe("markets:2026-11-25", (m) => a.push(m.type));
    s.subscribe("status", (m) => a.push(m.type));
    s.subscribe("settlements", (m) => a.push(m.type));
    const ws = last();
    ws.serverOpen();
    ws.serverMessage({
      type: "market",
      market: M,
      block: 1,
      state: "TRADING",
      winner: null,
      voidReason: null,
      voidPricesWad: [],
    });
    ws.serverMessage({ type: "heartbeat", indexedBlock: 1, headBlock: 1 });
    ws.serverMessage({ type: "settlement" });
    expect(a).toEqual(["market", "heartbeat", "settlement"]);
  });

  test("reference counting and teardown", () => {
    const s = mk();
    const u1 = s.subscribe(`trades:${M}`, () => {});
    const ws = last();
    ws.serverOpen();
    const u2 = s.subscribe(`trades:${M}`, () => {});
    expect(ws.sent).toHaveLength(1);
    u1();
    expect(ws.sent).toHaveLength(1);
    u2();
    expect(JSON.parse(ws.sent[1] as string)).toEqual({
      op: "unsubscribe",
      channels: [`trades:${M.toLowerCase()}`],
    });
    expect(ws.readyState).toBe(3);
    advance(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  test("reconnect backoff, reset after open, one subscribe with all channels", () => {
    const s = mk();
    s.subscribe("pool", () => {});
    s.subscribe(`prices:${M}`, () => {});
    last().serverOpen();
    last().serverDrop();
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      const before = FakeWebSocket.instances.length;
      waits.push(timers[0]?.ms ?? -1);
      advance(timers[0]?.ms ?? 0);
      expect(FakeWebSocket.instances).toHaveLength(before + 1);
      last().serverDrop();
    }
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    advance(30000);
    last().serverOpen();
    const sub = JSON.parse(last().sent[0] as string);
    expect(sub.op).toBe("subscribe");
    expect(sub.channels.sort()).toEqual(["pool", `prices:${M.toLowerCase()}`].sort());
    last().serverDrop();
    expect(timers[0]?.ms).toBe(1000);
  });

  test("heartbeat silence closes and reconnects", () => {
    const s = mk();
    s.subscribe("status", () => {});
    const first = last();
    first.serverOpen();
    advance(HEARTBEAT_TIMEOUT_MS - 1);
    expect(first.readyState).toBe(1);
    advance(1);
    expect(first.readyState).toBe(3);
    advance(1000);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  test("reorg and status callbacks; close stops reconnects", () => {
    const s = mk();
    const orgs: number[] = [];
    const sts: string[] = [];
    s.onReorg((b) => orgs.push(b));
    s.onStatus((x) => sts.push(x));
    s.subscribe("pool", () => {});
    const ws = last();
    ws.serverOpen();
    ws.serverMessage({ type: "reorg", fromBlock: 99 });
    expect(orgs).toEqual([99]);
    expect(sts).toContain("open");
    s.close();
    advance(100_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(sts[sts.length - 1]).toBe("closed");
  });

  test("api key is passed as the cls. subprotocol; none otherwise", () => {
    mk("k1").subscribe("pool", () => {});
    expect(last().protocols).toEqual(["closari.v1", "cls.k1"]);
    FakeWebSocket.instances = [];
    mk().subscribe("pool", () => {});
    expect(last().protocols).toBeUndefined();
  });

  test("close 1013 reconnects on the normal backoff", () => {
    mk().subscribe("pool", () => {});
    last().serverOpen();
    last().serverDrop(1013);
    expect(timers[0]?.ms).toBe(1000);
  });

  test("close 1008 waits 60 s, then resumes normal backoff", () => {
    expect(POLICY_CLOSE_DELAY_MS).toBe(60_000);
    mk().subscribe("pool", () => {});
    last().serverOpen();
    last().serverDrop(1008);
    expect(timers[0]?.ms).toBe(60_000);
    advance(59_999);
    expect(FakeWebSocket.instances).toHaveLength(1);
    advance(1);
    expect(FakeWebSocket.instances).toHaveLength(2);
    last().serverDrop();
    expect(timers[0]?.ms).toBe(1000);
  });

  test("same-tick subscribes become one message", () => {
    const s = mk();
    s.subscribe("pool", () => {});
    last().serverOpen();
    const ws = last();
    ws.sent = [];
    s.subscribe("status", () => {});
    s.subscribe("settlements", () => {});
    s.subscribe(`prices:${M}`, () => {});
    expect(ws.sent).toHaveLength(0);
    advance(0);
    expect(ws.sent).toHaveLength(1);
    expect(JSON.parse(ws.sent[0] as string).channels).toEqual([
      "status",
      "settlements",
      `prices:${M.toLowerCase()}`,
    ]);
  });

  test("same-tick unsubscribes are one message; subscribe then unsubscribe cancels", () => {
    const s = mk();
    const u0 = s.subscribe("pool", () => {});
    const u1 = s.subscribe("status", () => {});
    s.subscribe("settlements", () => {});
    const ws = last();
    ws.serverOpen();
    ws.sent = [];
    u0();
    u1();
    const tmp = s.subscribe(`trades:${M}`, () => {});
    tmp();
    advance(0);
    expect(ws.sent.map((x) => JSON.parse(x))).toEqual([
      { op: "unsubscribe", channels: ["pool", "status"] },
    ]);
  });

  test("the 51st channel is refused with one warning and no message", () => {
    const warns: unknown[] = [];
    const orig = console.warn;
    console.warn = (...a: unknown[]) => warns.push(a);
    try {
      const s = mk();
      const addr = (i: number) => `trades:0x${i.toString(16).padStart(40, "0")}`;
      for (let i = 0; i < 50; i++) s.subscribe(addr(i), () => {});
      const ws = last();
      ws.serverOpen();
      expect(JSON.parse(ws.sent[0] as string).channels).toHaveLength(50);
      const u = s.subscribe(addr(50), () => {});
      s.subscribe(addr(51), () => {});
      u();
      advance(0);
      expect(ws.sent).toHaveLength(1);
      expect(warns).toHaveLength(1);
    } finally {
      console.warn = orig;
    }
  });

  test("a channel the API does not accept is refused locally, never sent", () => {
    const warns: unknown[] = [];
    const orig = console.warn;
    console.warn = (...a: unknown[]) => warns.push(a);
    try {
      const s = mk();
      s.subscribe("pool", () => {});
      const ws = last();
      ws.serverOpen();
      ws.sent = [];
      for (const c of [`market:${M}`, "trades:x", "markets:25-11-2026", "prices"]) {
        s.subscribe(c, () => {});
      }
      advance(0);
      expect(ws.sent).toEqual([]);
      expect(warns).toHaveLength(4);
    } finally {
      console.warn = orig;
    }
  });

  test("a synchronous constructor throw schedules a retry and does not escape", () => {
    const s = mk();
    FakeWebSocket.throwNext = true;
    expect(() => s.subscribe("pool", () => {})).not.toThrow();
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(timers[0]?.ms).toBe(1000);
    advance(1000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  test("the same callback subscribed twice unsubscribes independently", () => {
    const s = mk();
    let n = 0;
    const cb = () => {
      n++;
    };
    const u1 = s.subscribe("pool", cb);
    const u2 = s.subscribe("pool", cb);
    last().serverOpen();
    last().serverMessage({ type: "pool" });
    expect(n).toBe(2);
    u1();
    u1();
    last().serverMessage({ type: "pool" });
    expect(n).toBe(3);
    u2();
    expect(last().readyState).toBe(3);
  });

  test("close() emits closed once and clears callbacks", () => {
    const s = mk();
    const sts: string[] = [];
    s.onStatus((x) => sts.push(x));
    s.subscribe("pool", () => {});
    last().serverOpen();
    sts.length = 0;
    s.close();
    expect(sts).toEqual(["closed"]);
    s.close();
    expect(sts).toEqual(["closed"]);
  });

  test("a socket stuck connecting is closed and retried", () => {
    const s = mk();
    s.subscribe("pool", () => {});
    const first = last();
    advance(HEARTBEAT_TIMEOUT_MS - 1);
    expect(first.readyState).toBe(0);
    advance(1);
    expect(first.readyState).toBe(3);
    advance(1000);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  test("unsubscribe then resubscribe in one tick sends nothing", () => {
    const s = mk();
    const u = s.subscribe("pool", () => {});
    s.subscribe("status", () => {});
    const ws = last();
    ws.serverOpen();
    ws.sent = [];
    u();
    s.subscribe("pool", () => {});
    advance(0);
    expect(ws.sent).toEqual([]);
  });

  test("close() clears reorg and status callbacks", () => {
    const s = mk();
    const orgs: number[] = [];
    const sts: string[] = [];
    s.onReorg((b) => orgs.push(b));
    s.onStatus((x) => sts.push(x));
    s.subscribe("pool", () => {});
    const ws = last();
    ws.serverOpen();
    s.close();
    sts.length = 0;
    ws.serverMessage({ type: "reorg", fromBlock: 1 });
    expect(orgs).toEqual([]);
    expect(sts).toEqual([]);
  });

  test("no reconnect after close() during a 1008 wait", () => {
    const s = mk();
    s.subscribe("pool", () => {});
    last().serverOpen();
    last().serverDrop(1008);
    s.close();
    advance(120_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  test("no reconnect after close() while the watchdog is pending", () => {
    const s = mk();
    s.subscribe("pool", () => {});
    s.close();
    advance(120_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(last().readyState).toBe(3);
  });
});

describe("reopenWatch", () => {
  test("true only when the socket opens again after it was open and dropped", () => {
    const w = reopenWatch();
    const seen = (
      ["connecting", "open", "open", "closed", "connecting", "open", "open"] as const
    ).map(w);
    expect(seen).toEqual([false, false, false, false, false, true, false]);
  });
  test("a first open after failed attempts is not a reopen", () => {
    const w = reopenWatch();
    expect((["connecting", "closed", "connecting", "open"] as const).map(w)).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });
});
