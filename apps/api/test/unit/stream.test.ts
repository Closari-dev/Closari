import { describe, expect, test } from "bun:test";
import { calendar } from "@closari/core";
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

  test("the watchdog: no ping within the timeout relistens, announces the gap and raises a warning", async () => {
    let listens = 0;
    let onlisten: (() => void) | undefined;
    let unlistens = 0;
    const raised: string[] = [];
    const sql = Object.assign(() => Promise.resolve([]), {
      listen: async (_c: string, _n: unknown, ol: () => void) => {
        listens++;
        onlisten = ol;
        ol();
        return { unlisten: async () => void unlistens++ };
      },
    });
    const deps = {
      sql,
      log() {},
      alerts: { raise: async (...a: string[]) => void raised.push(a[0] as string) },
    } as never;
    const hub = new StreamHub(deps, {
      pingMs: 20,
      pingTimeoutMs: 50,
      heartbeatMs: 10_000,
      reorgWindow: 64,
    });
    await hub.start();
    const w = fakeWs();
    hub.open(w.ws);
    await hub.onNotify('{"type":"pool","block":100}');
    await Bun.sleep(200);
    await hub.stop();
    expect(listens).toBeGreaterThanOrEqual(2);
    expect(unlistens).toBeGreaterThanOrEqual(1);
    expect(raised).toContain("streamListen");
    expect(w.sent).toContainEqual({ type: "reorg", fromBlock: 36 });
    void onlisten;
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
    expect(logs.some((l) => l.includes("could not be read"))).toBe(true);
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
    const t0 = Date.now();
    await hub.dispatch({ type: "market", market: M, block: 95 } as never); // gap from 90, sent now
    await hub.dispatch({ type: "market", market: M, block: 80 } as never); // within the interval: from 80
    await hub.dispatch({ type: "market", market: M, block: 97 } as never); // merged: still from 80
    await hub.dispatch({ type: "pool", block: 100 } as never);
    expect(reorgs()).toEqual([{ type: "reorg", fromBlock: 90 }]);
    while (reorgs().length < 2 && Date.now() - t0 < 3_000) await Bun.sleep(10);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(140);
    expect(reorgs()).toEqual([
      { type: "reorg", fromBlock: 90 },
      { type: "reorg", fromBlock: 80 },
    ]);
    await Bun.sleep(300); // nothing else is pending
    expect(reorgs()).toHaveLength(2);
    await hub.stop();
  });

  test("stop() cancels a trailing gap", async () => {
    const sql = (() => new Promise(() => {})) as never;
    const hub = new StreamHub({ sql, log() {} } as never, { dateTimeoutMs: 1, gapEveryMs: 50 });
    const w = fakeWs();
    hub.open(w.ws);
    await hub.dispatch({ type: "market", market: M, block: 1 } as never);
    await hub.dispatch({ type: "market", market: M, block: 2 } as never);
    await hub.dispatch({ type: "pool", block: 2 } as never);
    await hub.stop();
    await Bun.sleep(150);
    expect(w.sent.filter((m) => m.type === "reorg")).toHaveLength(1);
  });

  test("a failed re-listen is retried after pingTimeoutMs / 4, not after another timeout", async () => {
    let listens = 0;
    let fail = false;
    const at: number[] = [];
    const listen = Object.assign(
      async (_c: string, _n: unknown, ol: () => void) => {
        listens++;
        at.push(Date.now());
        if (fail) throw new Error("connection refused");
        ol();
        return { unlisten: async () => {} };
      },
      { channels: { closari: { stale: true } } as Record<string, unknown> },
    );
    const sql = Object.assign(() => Promise.resolve([]), { listen });
    const logs: string[] = [];
    const deps = {
      sql,
      log: (_l: string, m: string) => logs.push(m),
      alerts: { raise: async () => {} },
    } as never;
    // The regular watchdog runs far apart: only the retry timer can make the second attempt soon.
    const hub = new StreamHub(deps, { pingMs: 10_000, pingTimeoutMs: 400, heartbeatMs: 10_000 });
    await hub.start();
    fail = true;
    (hub as unknown as { lastPing: number }).lastPing = 0;
    const t0 = Date.now();
    await hub.watchdog(); // fails: the stale channel entry is dropped, a retry is due in 100 ms
    expect(listen.channels.closari).toBeUndefined();
    expect(logs).toContain("stream re-listen failed");
    fail = false;
    while (listens < 3 && Date.now() - t0 < 2_000) await Bun.sleep(5);
    expect(listens).toBe(3);
    expect((at[2] as number) - (at[1] as number)).toBeGreaterThanOrEqual(90);
    expect((at[2] as number) - (at[1] as number)).toBeLessThan(400);
    await hub.stop();
  });

  test("a re-listen stuck behind a dead connection times out: the listen client is discarded and the next attempt succeeds", async () => {
    let hang = false;
    let ended = 0;
    let listens = 0;
    const late: (() => void)[] = [];
    const listen = Object.assign(
      async (_c: string, _n: unknown, ol: () => void) => {
        listens++;
        if (hang) {
          // Never settles until the old client is ended.
          await new Promise<void>((_, reject) => late.push(() => reject(new Error("ended"))));
        }
        ol();
        return { unlisten: async () => {} };
      },
      {
        sql: {
          end: async () => {
            ended++;
            for (const f of late.splice(0)) f();
          },
        },
        channels: { closari: {} } as Record<string, unknown>,
      },
    );
    const sql = Object.assign(() => Promise.resolve([]), { listen });
    const logs: string[] = [];
    const deps = {
      sql,
      log: (_l: string, m: string) => logs.push(m),
      alerts: { raise: async () => {}, clear: async () => {} },
    } as never;
    const hub = new StreamHub(deps, { pingMs: 10_000, pingTimeoutMs: 80, heartbeatMs: 10_000 });
    await hub.start();
    hang = true;
    (hub as unknown as { lastPing: number }).lastPing = 0;
    await hub.watchdog(); // times out after 80 ms
    expect(logs).toContain("stream re-listen failed");
    expect(ended).toBe(1);
    expect((listen as { sql?: unknown }).sql).toBeUndefined();
    expect(listen.channels).toEqual({});
    hang = false;
    const t0 = Date.now();
    while (listens < 3 && Date.now() - t0 < 2_000) await Bun.sleep(5);
    expect(listens).toBe(3); // the retry, 20 ms later
    await hub.stop();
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
