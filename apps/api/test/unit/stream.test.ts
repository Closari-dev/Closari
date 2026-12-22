import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { calendar } from "@closari/core";
import type { Listener, ListenerEvents } from "@closari/db";
import { ApiError } from "../../src/errors.ts";
import { channelsOf, isChannel, STREAM_LIMITS, StreamHub, type WsData } from "../../src/stream.ts";

const M = "0x00000000000000000000000000000000000000A0";
const fakeWs = (data: Partial<WsData> = {}, buffered = 0) => {
  const sent: Record<string, unknown>[] = [];
  const state = { closed: null as [number, string] | null, terminated: 0 };
  const ws = {
    data: { ip: "a", keyHash: null, subs: new Set<string>(), ...data },
    getBufferedAmount: () => buffered,
    send: (s: string) => sent.push(JSON.parse(s)),
    close: (c: number, r: string) => {
      state.closed = [c, r];
    },
    terminate: () => {
      state.terminated++;
    },
  };
  return { ws: ws as never, data: ws.data as WsData, sent, state };
};

describe("stream routing and limits (spec §8.5)", () => {
  afterEach(() => {
    jest.useRealTimers(); // the tests of the gap interval run on a simulated clock
  });

  test("channel names", () => {
    for (const c of [
      `trades:${M}`,
      `prices:${M.toLowerCase()}`,
      "markets:2026-11-25",
      "settlements",
      "pool",
      "status",
    ])
      expect(isChannel(c)).toBe(true);
    for (const c of ["trades:0x12", "markets:yesterday", "all", ""])
      expect(isChannel(c)).toBe(false);
  });

  test("each message goes to its channel; reorg to everyone", () => {
    const date = () => "2026-11-25";
    expect(channelsOf({ type: "trade", market: M } as never, date)).toEqual([
      `trades:${M.toLowerCase()}`,
    ]);
    expect(channelsOf({ type: "prices", market: M } as never, date)).toEqual([
      `prices:${M.toLowerCase()}`,
    ]);
    expect(channelsOf({ type: "market", market: M } as never, date)).toEqual([
      "markets:2026-11-25",
    ]);
    expect(channelsOf({ type: "settlement" } as never, date)).toEqual(["settlements"]);
    expect(channelsOf({ type: "pool" } as never, date)).toEqual(["pool"]);
    expect(channelsOf({ type: "reorg", fromBlock: 1 }, date)).toBe("all");
  });

  test("a slow client is sent STREAM_BACKPRESSURE and terminated; its slot is freed by the close callback", () => {
    const hub = new StreamHub({} as never, { backpressureBytes: 10, perIp: 1 });
    const w = fakeWs({}, 11);
    hub.open(w.ws);
    hub.send(w.ws, { type: "heartbeat", indexedBlock: 1, headBlock: 1 });
    hub.send(w.ws, { type: "heartbeat", indexedBlock: 1, headBlock: 1 });
    expect(w.sent).toHaveLength(1); // the error frame only; nothing after it
    expect(w.sent[0]).toMatchObject({ type: "error", code: "STREAM_BACKPRESSURE" });
    expect(w.state.terminated).toBe(1);
    expect(hub.size).toBe(1);
    expect(hub.admit("a", null)).toBe("RATE_LIMITED"); // still holds the slot
    hub.websocket().close(w.ws); // Bun's close callback
    expect(hub.size).toBe(0);
    expect(hub.admit("a", null)).toBeNull();
  });

  test("limits: 20 per client IP in total, the process total, and the pending-upgrade cap", () => {
    const hub = new StreamHub({} as never, { maxConnections: 25, maxPending: 3 });
    for (let i = 0; i < 20; i++) {
      expect(hub.admit("c", `key${i}`)).toBeNull();
      hub.open(fakeWs({ ip: "c", keyHash: `key${i}` }).ws);
    }
    expect(hub.admit("c", "another")).toBe("RATE_LIMITED");
    for (let i = 0; i < 5; i++) hub.open(fakeWs({ ip: `d${i}`, keyHash: `d${i}` }).ws);
    expect(hub.admit("e", null)).toBe("RATE_LIMITED"); // 25 of 25
    const h2 = new StreamHub({} as never, { maxPending: 3 });
    const rel = [1, 2, 3].map((i) => h2.reserve(`p${i}`, null));
    expect(h2.admit("q", null)).toBe("RATE_LIMITED");
    rel[0]?.();
    expect(h2.admit("q", null)).toBeNull();
  });

  test("defaults", () => {
    expect(STREAM_LIMITS).toMatchObject({
      perIp: 3,
      perKey: 10,
      perClient: 20,
      maxConnections: 2_000,
      maxPending: 200,
      backpressureBytes: 262_144,
    });
  });

  test("3 connections per IP without a key, 10 per key", () => {
    const hub = new StreamHub({} as never);
    const open = (ip: string, key: string | null) => {
      const r = hub.admit(ip, key);
      if (r === null) hub.open(fakeWs({ ip, keyHash: key }).ws);
      return r;
    };
    expect([open("a", null), open("a", null), open("a", null), open("a", null)]).toEqual([
      null,
      null,
      null,
      "RATE_LIMITED",
    ]);
    for (let i = 0; i < 10; i++) expect(open(`k${i}`, "h")).toBeNull();
    expect(open("z", "h")).toBe("RATE_LIMITED");
  });

  test("the IP limit counts an IPv6 client by its /64; a closed connection frees its slot", () => {
    const hub = new StreamHub({} as never);
    const conns = [1, 2, 3].map((i) => fakeWs({ ip: `2001:db8:1:2::${i}` }));
    for (const c of conns) {
      expect(hub.admit(c.data.ip, null)).toBeNull();
      hub.open(c.ws);
    }
    expect(hub.admit("2001:db8:1:2:ffff::9", null)).toBe("RATE_LIMITED");
    expect(hub.admit("2001:db8:1:3::1", null)).toBeNull();
    hub.close(conns[0]?.ws as never);
    hub.close(conns[0]?.ws as never); // closing twice frees one slot only
    expect(hub.admit("2001:db8:1:2::77", null)).toBeNull();
  });

  test("a slot reserved at upgrade counts until open", () => {
    const hub = new StreamHub({} as never);
    const rel = [1, 2, 3].map(() => hub.reserve("a", null));
    expect(hub.admit("a", null)).toBe("RATE_LIMITED");
    const w = fakeWs({ release: rel[0] });
    hub.open(w.ws); // frees the reservation and counts the connection: still 3
    expect(hub.admit("a", null)).toBe("RATE_LIMITED");
    rel[1]?.();
    rel[2]?.();
    rel[2]?.();
    expect(hub.admit("a", null)).toBeNull();
  });

  test("subscribe is all or nothing at 50 channels, case-folds addresses, and unsubscribes", async () => {
    const hub = new StreamHub({ guards: [], log() {} } as never);
    const w = fakeWs();
    const subs = (n: number, from = 0) =>
      Array.from({ length: n }, (_, i) => `trades:0x${(i + from).toString(16).padStart(40, "0")}`);
    await hub.message(w.ws, JSON.stringify({ op: "subscribe", channels: [`trades:${M}`] }));
    expect(w.data.subs.has(`trades:${M.toLowerCase()}`)).toBe(true);
    await hub.message(w.ws, JSON.stringify({ op: "subscribe", channels: subs(50, 100) }));
    expect(w.sent.at(-1)).toMatchObject({ type: "error", code: "RATE_LIMITED" });
    expect(w.data.subs.size).toBe(1); // nothing of the refused request was added
    await hub.message(w.ws, JSON.stringify({ op: "subscribe", channels: subs(49) }));
    expect(w.data.subs.size).toBe(50);
    await hub.message(w.ws, JSON.stringify({ op: "unsubscribe", channels: [`trades:${M}`] }));
    expect(w.data.subs.size).toBe(49);
    for (const bad of [
      "x",
      "[]",
      "null",
      JSON.stringify({ op: "subscribe", channels: ["pool", 3] }),
    ]) {
      await hub.message(w.ws, bad);
      expect(w.sent.at(-1)).toMatchObject({ code: "BAD_REQUEST" });
    }
  });

  test("a subscribe applies its known channels and answers one error per unknown channel", async () => {
    const hub = new StreamHub({ guards: [], log() {} } as never, { errorBurst: 3 });
    const w = fakeWs();
    await hub.message(
      w.ws,
      JSON.stringify({
        op: "subscribe",
        channels: ["pool", "everything", `trades:${M}`, "markets:yesterday", "everything"],
      }),
    );
    expect([...w.data.subs].sort()).toEqual(["pool", `trades:${M.toLowerCase()}`]);
    expect(w.sent).toEqual([
      { type: "error", code: "BAD_REQUEST", message: expect.any(String), channel: "everything" },
      {
        type: "error",
        code: "BAD_REQUEST",
        message: expect.any(String),
        channel: "markets:yesterday",
      },
    ]);
    // Only unknown channels: nothing changes. Each message counts once towards the error burst (3 here).
    await hub.message(w.ws, JSON.stringify({ op: "subscribe", channels: ["a", "b", "c", "d"] }));
    expect(w.sent).toHaveLength(6);
    expect(w.data.subs.size).toBe(2);
    expect(w.state.closed).toBeNull();
    // Unsubscribe the same way: the known ones go, the unknown ones are named.
    await hub.message(w.ws, JSON.stringify({ op: "unsubscribe", channels: ["pool", "x"] }));
    expect([...w.data.subs]).toEqual([`trades:${M.toLowerCase()}`]);
    expect(w.sent.at(-1)).toMatchObject({ code: "BAD_REQUEST", channel: "x" });
    expect(w.state.closed?.[0]).toBe(1008); // the third counted error
  });

  test("the 50-channel cap stays all or nothing, unknown channels or not", async () => {
    const hub = new StreamHub({ guards: [], log() {} } as never);
    const w = fakeWs();
    const subs = (n: number, from = 0) =>
      Array.from({ length: n }, (_, i) => `trades:0x${(i + from).toString(16).padStart(40, "0")}`);
    await hub.message(w.ws, JSON.stringify({ op: "subscribe", channels: subs(40) }));
    // 11 known (51 in all) and one unknown: the known ones are refused together.
    await hub.message(
      w.ws,
      JSON.stringify({ op: "subscribe", channels: [...subs(11, 100), "nope"] }),
    );
    expect(w.data.subs.size).toBe(40);
    expect(w.sent.map((m) => [m.code, m.channel])).toEqual([
      ["BAD_REQUEST", "nope"],
      ["RATE_LIMITED", undefined],
    ]);
    // A message naming more than 50 channels is refused whole, with no reply per channel.
    await hub.message(
      w.ws,
      JSON.stringify({ op: "subscribe", channels: [...subs(9, 200), ...Array(42).fill("x")] }),
    );
    expect(w.data.subs.size).toBe(40);
    expect(w.sent.at(-1)).toMatchObject({ code: "RATE_LIMITED" });
    expect(w.sent).toHaveLength(3);
  });

  test("each subscribe message runs the guards; a refusal answers with its code and changes nothing", async () => {
    let calls = 0;
    const guard = async () => {
      calls++;
      if (calls === 2) throw new ApiError("RATE_LIMITED", { bucket: "read" }, 3);
    };
    const hub = new StreamHub({ guards: [guard], log() {} } as never);
    const client = { ip: "a", apiKey: null } as never;
    const w = fakeWs({ client });
    await hub.message(w.ws, JSON.stringify({ op: "subscribe", channels: ["pool"] }));
    await hub.message(w.ws, JSON.stringify({ op: "subscribe", channels: ["settlements"] }));
    expect([...w.data.subs]).toEqual(["pool"]);
    expect(w.sent.at(-1)).toMatchObject({ code: "RATE_LIMITED" });
  });

  test("dispatch reaches only subscribers, except reorg", async () => {
    const hub = new StreamHub({} as never);
    const a = fakeWs({ subs: new Set(["pool"]) });
    const b = fakeWs({ ip: "b" });
    hub.open(a.ws);
    hub.open(b.ws);
    await hub.dispatch({ type: "pool", block: 1 } as never);
    await hub.dispatch({ type: "reorg", fromBlock: 5 });
    expect(a.sent.map((m) => m.type)).toEqual(["pool", "reorg"]);
    expect(b.sent.map((m) => m.type)).toEqual(["reorg"]);
  });

  test("onNotify ignores garbage, a missing market and an unknown type; a good payload is dispatched", async () => {
    const hub = new StreamHub({ log() {} } as never);
    const w = fakeWs({ subs: new Set(["pool"]) });
    hub.open(w.ws);
    for (const bad of [
      "garbage",
      "null",
      "42",
      '{"type":"trade"}',
      '{"type":"trade","market":"nope"}',
      '{"type":"mystery","market":"0x00000000000000000000000000000000000000a0"}',
      '{"type":"reorg"}',
    ])
      expect(hub.onNotify(bad)).toBeNull();
    expect(hub.onNotify('{"type":"ping"}')).toBeNull();
    await hub.onNotify('{"type":"pool","block":9}');
    expect(w.sent.map((m) => m.type)).toEqual(["pool"]);
  });

  test("dispatch keeps the order: a reorg never overtakes an earlier message", async () => {
    // The market's day is not known yet: its lookup is slow, the reorg that follows is not.
    const sql = (() => new Promise((r) => setTimeout(() => r([{ day_id: 5 }]), 40))) as never;
    const hub = new StreamHub({ sql, log() {} } as never);
    const w = fakeWs({ subs: new Set([`markets:${calendar.isoOf(5)}`]) });
    hub.open(w.ws);
    const a = hub.dispatch({ type: "market", market: M, block: 1 } as never);
    const b = hub.dispatch({ type: "reorg", fromBlock: 1 });
    await Promise.all([a, b]);
    expect(w.sent.map((m) => m.type)).toEqual(["market", "reorg"]);
  });

  test("a connection with 16 messages waiting is refused further ones and closed with 1008", async () => {
    let gate: () => void = () => {};
    const held = new Promise<void>((r) => {
      gate = r;
    });
    const hub = new StreamHub({ guards: [() => held], log() {} } as never);
    const w = fakeWs({ client: { ip: "a", apiKey: null } as never });
    const all = Array.from({ length: 16 }, () => hub.message(w.ws, "{}"));
    expect(w.state.closed).toBeNull();
    await hub.message(w.ws, "{}");
    expect(w.sent.at(-1)).toMatchObject({ code: "RATE_LIMITED" });
    expect(w.state.closed?.[0]).toBe(1008);
    gate();
    await Promise.all(all);
  });

  test("20 error replies within a minute close the connection", async () => {
    const hub = new StreamHub({ guards: [], log() {} } as never);
    const w = fakeWs();
    for (let i = 0; i < 19; i++) await hub.message(w.ws, "nope");
    expect(w.state.closed).toBeNull();
    await hub.message(w.ws, "nope");
    expect(w.sent).toHaveLength(20);
    expect(w.state.closed?.[0]).toBe(1008);
  });

  test("a market whose day read hangs is dropped after the timeout with a warning and a gap reorg; the chain moves on", async () => {
    const sql = (() => new Promise(() => {})) as never;
    const logs: string[] = [];
    const hub = new StreamHub({ sql, log: (_l: string, m: string) => logs.push(m) } as never, {
      dateTimeoutMs: 30,
    });
    const w = fakeWs({ subs: new Set(["markets:2026-01-02"]) });
    hub.open(w.ws);
    await hub.onNotify('{"type":"pool","block":100}');
    const a = hub.dispatch({ type: "market", market: M, block: 99 } as never);
    const b = hub.dispatch({ type: "reorg", fromBlock: 3 });
    await Promise.all([a, b]);
    await hub.dispatch({ type: "pool", block: 100 } as never); // the gap was queued behind b
    expect(w.sent).toEqual([
      { type: "reorg", fromBlock: 3 },
      { type: "reorg", fromBlock: 36 },
    ]);
    expect(logs).toEqual([
      "stream: a market's day could not be read; the message is dropped",
      "stream notifications may have been missed: a market message was dropped",
    ]);
  });

  test("a market whose day read fails is dropped with a gap reorg too", async () => {
    const sql = (() => Promise.reject(new Error("connection refused"))) as never;
    const hub = new StreamHub({ sql, log() {} } as never, { dateTimeoutMs: 5_000 });
    const w = fakeWs({ subs: new Set(["markets:2026-01-02"]) });
    hub.open(w.ws);
    await hub.dispatch({ type: "market", market: M, block: 7 } as never);
    await hub.dispatch({ type: "pool", block: 7 } as never);
    expect(w.sent).toEqual([{ type: "reorg", fromBlock: 0 }]);
  });

  test("gap announcements are rate limited but trailing: a second gap within the interval is sent when it ends", async () => {
    jest.useFakeTimers();
    const sql = (() => new Promise(() => {})) as never;
    const hub = new StreamHub({ sql, log() {} } as never, {
      dateTimeoutMs: 1,
      gapEveryMs: 150,
      reorgWindow: 10,
    });
    const w = fakeWs();
    hub.open(w.ws);
    await hub.onNotify('{"type":"pool","block":100}');
    const reorgs = () => w.sent.filter((m) => m.type === "reorg");
    void hub.dispatch({ type: "market", market: M, block: 95 } as never); // gap from 90, sent now
    void hub.dispatch({ type: "market", market: M, block: 80 } as never); // within the interval: from 80
    void hub.dispatch({ type: "market", market: M, block: 97 } as never); // merged: still from 80
    void hub.dispatch({ type: "pool", block: 100 } as never);
    await pass(140, 1);
    expect(reorgs()).toEqual([{ type: "reorg", fromBlock: 90 }]);
    await pass(20, 1);
    expect(reorgs()).toEqual([
      { type: "reorg", fromBlock: 90 },
      { type: "reorg", fromBlock: 80 },
    ]);
    await pass(300); // nothing else is pending
    expect(reorgs()).toHaveLength(2);
    await hub.stop();
  });

  test("stop() cancels a trailing gap", async () => {
    jest.useFakeTimers();
    const sql = (() => new Promise(() => {})) as never;
    const hub = new StreamHub({ sql, log() {} } as never, { dateTimeoutMs: 1, gapEveryMs: 50 });
    const w = fakeWs();
    hub.open(w.ws);
    void hub.dispatch({ type: "market", market: M, block: 1 } as never);
    void hub.dispatch({ type: "market", market: M, block: 2 } as never);
    void hub.dispatch({ type: "pool", block: 2 } as never);
    await pass(10, 1);
    await hub.stop();
    await pass(150);
    expect(w.sent.filter((m) => m.type === "reorg")).toHaveLength(1);
  });

  test("a capacity warning above 80 % of the connections, resolved below 70 %", () => {
    const calls: string[] = [];
    const alerts = {
      raise: async (k: string) => void calls.push(`raise:${k}`),
      clear: async (k: string) => void calls.push(`clear:${k}`),
    };
    const hub = new StreamHub({ alerts, log() {} } as never, {
      maxConnections: 10,
      perIp: 99,
      perClient: 99,
    });
    const all = Array.from({ length: 9 }, (_, i) => fakeWs({ ip: `i${i}` }));
    for (const c of all.slice(0, 8)) hub.open(c.ws);
    expect(calls).toEqual([]);
    hub.open(all[8]?.ws as never); // 9 > 8
    expect(calls).toEqual(["raise:streamCapacity"]);
    for (const c of all.slice(0, 2)) hub.close(c.ws); // 7: not below 70 % yet
    expect(calls).toHaveLength(1);
    hub.close(all[2]?.ws as never); // 6 < 7
    expect(calls).toEqual(["raise:streamCapacity", "clear:streamCapacity"]);
  });
});

/** The hub's LISTEN connections without a database: each call of `listen` opens one. */
function fakeListen() {
  type Conn = { on: ListenerEvents; at: number; ended: number };
  const conns: Conn[] = [];
  /** What the connections opened from now on do. */
  const next = {
    does: "answer" as "answer" | "answer late" | "refuse" | "hang",
    lateMs: 0,
    /** Runs this many promise steps (one or more: never within `listen` itself) after the connection was opened. */
    after: null as { steps: number; run: (on: ListenerEvents) => void } | null,
    endHangs: false,
  };
  const listen = (on: ListenerEvents): Listener => {
    const conn: Conn = { on, at: Date.now(), ended: 0 };
    conns.push(conn);
    let abort: (e: Error) => void = () => {};
    const ready = new Promise<void>((resolve, reject) => {
      abort = reject;
      if (next.does === "answer") resolve();
      if (next.does === "answer late") setTimeout(resolve, next.lateMs);
      if (next.does === "refuse") reject(new Error("connection refused"));
    });
    ready.catch(() => {});
    const { after, endHangs } = next;
    if (after)
      void (async () => {
        for (let i = 0; i < after.steps; i++) await null;
        after.run(on);
      })();
    return {
      ready,
      end: () => {
        conn.ended++;
        abort(new Error("ended"));
        return endHangs ? new Promise(() => {}) : Promise.resolve();
      },
    };
  };
  return { conns, next, listen };
}

/** Moves the simulated clock on, letting promises settle at every step. */
async function pass(ms: number, step = 50) {
  for (let left = ms; left > 0; left -= step) {
    jest.advanceTimersByTime(Math.min(step, left));
    for (let i = 0; i < 20; i++) await null;
  }
}

describe("the stream's LISTEN connection, on a simulated clock with the default limits (spec §7.1)", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  /** A hub with one client. Postgres sends the watchdog's pings back while `pings.answered`. */
  function setup() {
    const { conns, next, listen } = fakeListen();
    const logs: string[] = [];
    const alerts: string[] = [];
    const pings = { answered: true, sent: 0 };
    const deps = {
      listen,
      sql: async (_query: unknown, _channel: string, payload: string) => {
        pings.sent++;
        if (pings.answered) conns.at(-1)?.on.onNotify(payload);
        return [];
      },
      meta: async () => ({ indexedBlock: 1, headBlock: 1 }),
      log: (_level: string, msg: string) => void logs.push(msg),
      alerts: {
        raise: async (key: string) => void alerts.push(`raise ${key}`),
        clear: async (key: string) => void alerts.push(`clear ${key}`),
      },
    } as never;
    const hub = new StreamHub(deps);
    const w = fakeWs({ subs: new Set(["pool"]) });
    hub.open(w.ws);
    const pool = (block: number) => JSON.stringify({ type: "pool", block });
    return {
      hub,
      conns,
      next,
      logs,
      alerts,
      pings,
      pool,
      hear: (block: number) => conns.at(-1)?.on.onNotify(pool(block)),
      /** The connection in use closes by itself. */
      lose: () => conns.at(-1)?.on.onClose(new Error("closed")),
      blocks: () => w.sent.filter((m) => m.type === "pool").map((m) => m.block),
      reorgs: () => w.sent.filter((m) => m.type === "reorg"),
      /** When each try after the connection was lost started, counted from then. */
      triesSince: (t0: number, from = 1) => conns.slice(from).map((c) => c.at - t0),
    };
  }
  const apart = (at: number[]) =>
    at.slice(1).map((x, i) => ({ from: at[i] as number, ms: x - (at[i] as number) }));

  test("start() fails when the LISTEN is refused, never answered or cut off, and leaves no connection open", async () => {
    const a = setup();
    a.next.does = "refuse";
    await expect(a.hub.start()).rejects.toThrow("refused");
    expect(a.conns.map((c) => c.ended)).toEqual([1]);
    const b = setup();
    b.next.does = "hang";
    const failed = b.hub.start().then(
      () => null,
      (e: unknown) => e,
    );
    await pass(STREAM_LIMITS.relistenSlowMs);
    expect(String(await failed)).toContain("timed out");
    expect(b.conns.map((c) => c.ended)).toEqual([1]);
    const c = setup();
    c.next.does = "hang";
    c.next.after = { steps: 1, run: (on) => on.onClose(new Error("closed")) };
    await expect(c.hub.start()).rejects.toThrow("ended");
    await pass(60_000); // it failed, so nothing listens again behind its caller's back
    expect(c.conns.map((x) => x.ended)).toEqual([1]);
  });

  test("a connection whose pings come back is kept", async () => {
    const h = setup();
    await h.hub.start();
    await pass(600_000, 1_000);
    expect(h.conns).toHaveLength(1);
    expect(h.pings.sent).toBe(20);
    expect([h.alerts, h.reorgs(), h.logs]).toEqual([[], [], []]);
    await h.hub.stop();
    expect(h.conns[0]?.ended).toBe(1);
  });

  test("no ping within the timeout: the silent connection is ended, a new one listens, the gap is announced; the ping that comes back clears the warning", async () => {
    const h = setup();
    await h.hub.start();
    h.hear(100);
    h.pings.answered = false;
    await pass(STREAM_LIMITS.pingTimeoutMs);
    expect([h.conns.length, h.alerts]).toEqual([1, []]);
    await pass(STREAM_LIMITS.pingMs + 100);
    expect(h.conns.map((c) => c.ended)).toEqual([1, 0]);
    expect(h.alerts).toEqual(["raise streamListen"]);
    expect(h.reorgs()).toEqual([{ type: "reorg", fromBlock: 36 }]);
    h.hear(101);
    await pass(100);
    expect(h.blocks()).toEqual([100, 101]);
    h.pings.answered = true;
    await pass(STREAM_LIMITS.pingMs);
    expect(h.alerts).toEqual(["raise streamListen", "clear streamListen"]);
    expect(h.conns).toHaveLength(2);
    await h.hub.stop();
  });

  test("a connection that closes is replaced at once, with one gap and no warning", async () => {
    const h = setup();
    await h.hub.start();
    h.hear(100);
    await pass(10_000);
    h.lose();
    await pass(50);
    expect(h.conns.map((c) => c.ended)).toEqual([1, 0]);
    h.hear(101);
    await pass(60_000);
    expect(h.blocks()).toEqual([100, 101]);
    expect(h.reorgs()).toEqual([{ type: "reorg", fromBlock: 36 }]);
    expect([h.conns.length, h.alerts]).toEqual([2, []]);
    await h.hub.stop();
  });

  test("the database goes away: tries at most 2 s apart for the opening minute, slower after it, and one gap when it is back", async () => {
    const h = setup();
    await h.hub.start();
    h.hear(100);
    await pass(10_000);
    h.next.does = "refuse";
    const t0 = Date.now();
    h.lose();
    await pass(180_000);
    const at = h.triesSince(t0);
    expect(at[0]).toBeLessThanOrEqual(50);
    const minute = apart(at).filter((x) => x.from < 60_000);
    expect(minute.length).toBeGreaterThanOrEqual(30);
    expect(Math.max(...minute.map((x) => x.ms))).toBeLessThanOrEqual(2_000);
    const later = apart(at).filter((x) => x.from > 62_000);
    expect(later.length).toBeGreaterThan(3);
    expect(Math.min(...later.map((x) => x.ms))).toBeGreaterThan(2_000);
    expect(h.conns.every((c) => c.ended === 1)).toBe(true);
    expect(h.reorgs()).toEqual([]);
    h.next.does = "answer";
    await pass(STREAM_LIMITS.relistenSlowMs);
    expect(h.conns.at(-1)?.ended).toBe(0);
    const n = h.conns.length;
    await pass(120_000);
    expect(h.conns).toHaveLength(n);
    expect(h.reorgs()).toEqual([{ type: "reorg", fromBlock: 36 }]);
    await h.hub.stop();
  });

  test("the computer's clock was set back an hour before the connection is lost: it is still replaced within 2 s", async () => {
    const h = setup();
    await h.hub.start();
    await pass(10_000);
    jest.setSystemTime(Date.now() - 3_600_000);
    h.lose();
    await pass(2_000);
    expect(h.conns.map((c) => c.ended)).toEqual([1, 0]);
    expect(h.reorgs()).toHaveLength(1);
    await h.hub.stop();
  });

  test("a try that hangs is cut when the next is due: still at most 2 s apart, and none is left open", async () => {
    const h = setup();
    await h.hub.start();
    await pass(10_000);
    h.next.does = "hang";
    const t0 = Date.now();
    h.lose();
    await pass(20_000);
    const at = h.triesSince(t0);
    expect(at.length).toBeGreaterThanOrEqual(10);
    expect(Math.max(...apart(at).map((x) => x.ms))).toBeLessThanOrEqual(2_000);
    expect(h.conns.slice(0, -1).every((c) => c.ended === 1)).toBe(true);
    h.next.does = "answer";
    await pass(2_000);
    expect(h.reorgs()).toHaveLength(1);
    await h.hub.stop();
  });

  test("a database that is up but takes 5 s to answer is listened to again once the opening minute is over", async () => {
    const h = setup();
    await h.hub.start();
    await pass(10_000);
    Object.assign(h.next, { does: "answer late", lateMs: 5_000 });
    h.lose();
    await pass(STREAM_LIMITS.relistenQuickMs);
    expect(h.reorgs()).toEqual([]);
    await pass(STREAM_LIMITS.relistenSlowMs + 5_000);
    expect(h.reorgs()).toHaveLength(1);
    await h.hub.stop();
  });

  test("an outage longer than the ping timeout raises the warning once and sends no pings; the ping after it clears the warning", async () => {
    const h = setup();
    await h.hub.start();
    await pass(10_000);
    h.next.does = "refuse";
    h.lose();
    await pass(300_000);
    expect(h.alerts).toEqual(["raise streamListen"]);
    expect(h.pings.sent).toBe(0);
    h.next.does = "answer";
    await pass(STREAM_LIMITS.relistenSlowMs + STREAM_LIMITS.pingMs);
    expect(h.alerts).toEqual(["raise streamListen", "clear streamListen"]);
    expect(h.reorgs()).toHaveLength(1);
    await h.hub.stop();
  });

  test("what an older connection still reports is ignored", async () => {
    const h = setup();
    await h.hub.start();
    h.hear(100);
    const old = h.conns[0]?.on as ListenerEvents;
    h.lose();
    await pass(2_000);
    old.onNotify(h.pool(200));
    old.onClose(new Error("closed again"));
    await pass(5_000);
    h.hear(101);
    await pass(50);
    expect(h.conns).toHaveLength(2);
    expect(h.blocks()).toEqual([100, 101]);
    expect(h.reorgs()).toHaveLength(1);
    await h.hub.stop();
  });

  test("the gap counts from the last block before the loss, also when a newer one arrives before it is announced", async () => {
    const h = setup();
    await h.hub.start();
    h.hear(100);
    await pass(10_000);
    h.next.after = { steps: 1, run: (on) => on.onNotify(h.pool(5_000)) };
    h.lose();
    await pass(100);
    expect(h.blocks()).toEqual([100, 5_000]);
    expect(h.reorgs()).toEqual([{ type: "reorg", fromBlock: 36 }]);
    await h.hub.stop();
  });

  test("a connection that closes right after its LISTEN is replaced, whatever the moment", async () => {
    for (let steps = 1; steps <= 12; steps++) {
      const h = setup();
      await h.hub.start();
      await pass(10_000);
      h.next.after = { steps, run: (on) => on.onClose(new Error("closed")) };
      h.lose();
      await pass(50);
      h.next.after = null;
      await pass(10_000);
      expect([steps, h.conns.map((c) => c.ended)]).toEqual([steps, [1, 1, 0]]);
      expect(h.reorgs().length).toBeGreaterThan(0);
      await h.hub.stop();
    }
  });

  test("stop() during an outage, between two tries or in the middle of one: no further try, no gap, nothing left open", async () => {
    for (const does of ["refuse", "hang"] as const) {
      const h = setup();
      await h.hub.start();
      await pass(10_000);
      h.next.does = does;
      h.lose();
      await pass(4_000);
      expect(h.conns.at(-1)?.ended).toBe(does === "refuse" ? 1 : 0); // between two tries; in the middle of one
      await h.hub.stop();
      const n = h.conns.length;
      h.next.does = "answer";
      await pass(60_000);
      expect([does, h.conns.length]).toEqual([does, n]);
      expect(h.conns.every((c) => c.ended === 1)).toBe(true);
      expect(h.reorgs()).toEqual([]);
    }
  });

  test("stop() does not wait for a connection that never closes", async () => {
    const h = setup();
    h.next.endHangs = true;
    await h.hub.start();
    let stopped = false;
    void h.hub.stop().then(() => {
      stopped = true;
    });
    await pass(STREAM_LIMITS.stopTimeoutMs);
    expect(stopped).toBe(true);
  });
});
