import { describe, expect, test } from "bun:test";
import { ApiError } from "../../src/errors.ts";
import { channelsOf, isChannel, StreamHub, type WsData } from "../../src/stream.ts";

const M = "0x00000000000000000000000000000000000000A0";
const fakeWs = (data: Partial<WsData> = {}, buffered = 0) => {
  const sent: Record<string, unknown>[] = [];
  const state = { closed: null as [number, string] | null };
  const ws = {
    data: { ip: "a", keyHash: null, subs: new Set<string>(), ...data },
    getBufferedAmount: () => buffered,
    send: (s: string) => sent.push(JSON.parse(s)),
    close: (c: number, r: string) => {
      state.closed = [c, r];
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

  test("a slow client past 1 MB is sent STREAM_BACKPRESSURE and closed", () => {
    const hub = new StreamHub({} as never, { backpressureBytes: 10 });
    const w = fakeWs({}, 11);
    hub.open(w.ws);
    hub.send(w.ws, { type: "heartbeat", indexedBlock: 1, headBlock: 1 });
    expect(w.sent[0]).toMatchObject({ type: "error", code: "STREAM_BACKPRESSURE" });
    expect(w.state.closed).toEqual([1013, "STREAM_BACKPRESSURE"]);
    expect(hub.size).toBe(0);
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
});
