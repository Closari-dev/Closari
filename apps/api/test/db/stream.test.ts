import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import net from "node:net";
import { openDb, type Sql } from "@closari/db";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import { type IndexerCtx, ingestPage, installDerived, rewind } from "@closari/indexer";
import { SCENARIO as S, scenarioLogs, scenarioReader, testCtx } from "@closari/indexer/testing";
import { createApp } from "../../src/app.ts";
import { installAccess } from "../../src/deps.ts";
import type { KeyService } from "../../src/keys.ts";
import { STREAM_LIMITS, StreamHub, streamUpgrade } from "../../src/stream.ts";
import { testDeps } from "../support.ts";

describe.skipIf(noPg())("WS /v1/stream (spec §8.5)", () => {
  let t: TestDb;
  let ix: IndexerCtx;
  let hub: StreamHub;
  let keys: KeyService;
  let server: ReturnType<typeof Bun.serve>;
  let url = "";
  beforeAll(async () => {
    t = await freshDatabase();
    ix = await testCtx(t, scenarioReader());
    installDerived(ix);
    const deps = testDeps(t.sql, {}, { DATABASE_URL: t.url });
    keys = installAccess(deps);
    hub = new StreamHub(deps, { heartbeatMs: 200 });
    await hub.start();
    const app = createApp(deps);
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req, srv) {
        const r = await streamUpgrade(req, srv, deps, hub);
        return r === null ? app.fetch(req, { peer: srv.requestIP(req)?.address ?? "" }) : r;
      },
      websocket: hub.websocket(),
    });
    url = `ws://127.0.0.1:${server.port}/v1/stream`;
  });
  afterAll(async () => {
    await hub?.stop();
    server?.stop(true);
    await t?.drop();
  });

  function connect(
    ip?: string,
    extra: Record<string, string> = {},
  ): Promise<{ ws: WebSocket; got: Record<string, unknown>[] }> {
    return new Promise((resolve, reject) => {
      const headers = { ...(ip ? { "x-real-ip": ip } : {}), ...extra };
      const ws = new WebSocket(url, { headers } as never);
      const got: Record<string, unknown>[] = [];
      ws.onmessage = (e) => got.push(JSON.parse(String(e.data)));
      ws.onopen = () => resolve({ ws, got });
      ws.onerror = () => reject(new Error("refused"));
    });
  }
  const until = async (pred: () => boolean, ms = 3_000) => {
    const end = Date.now() + ms;
    while (!pred() && Date.now() < end) await Bun.sleep(20);
    return pred();
  };
  /** Waits until the server has handled every message sent so far: a connection's messages are handled in order, so
   *  the reply to a malformed one comes after them. */
  const synced = async (ws: WebSocket, got: Record<string, unknown>[]) => {
    const errors = () => got.filter((m) => m.type === "error").length;
    const n = errors();
    ws.send("sync");
    expect(await until(() => errors() > n)).toBe(true);
  };
  const POOL = {
    type: "pool",
    block: 7,
    freeCash: "1",
    reserved: "0",
    navInstant: "1",
    navDeposit: "1",
    totalSupply: "1",
  };

  test("subscribe, then receive trades and prices as the indexer commits; settlements; heartbeats", async () => {
    const a = await connect("10.3.0.1");
    a.ws.send(
      JSON.stringify({
        op: "subscribe",
        channels: [`trades:${S.m0}`, `prices:${S.m0}`, "settlements", "markets:2026-11-25"],
      }),
    );
    await synced(a.ws, a.got);
    await ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs: scenarioLogs() });
    expect(await until(() => a.got.filter((m) => m.type === "trade").length === 3)).toBe(true);
    expect(a.got.filter((m) => m.type === "prices").length).toBe(3);
    expect(a.got.filter((m) => m.type === "settlement").length).toBe(1);
    expect(a.got.find((m) => m.type === "settlement")).toMatchObject({
      final: true,
      dayVoid: "NONE",
      roundId: S.closeRound.toString(),
    });
    expect(await until(() => a.got.filter((m) => m.type === "market").length === 3)).toBe(true);
    expect(a.got.find((m) => m.type === "trade")).toMatchObject({
      market: S.m0,
      owner: S.alice,
      isBuy: true,
      shares: "20000000",
    });
    expect(await until(() => a.got.some((m) => m.type === "heartbeat"))).toBe(true);
    a.ws.close();
  });

  test("reorg reaches every connection", async () => {
    const b = await connect("10.3.0.2");
    await rewind(ix, 21);
    expect(await until(() => b.got.some((m) => m.type === "reorg"))).toBe(true);
    expect(b.got.find((m) => m.type === "reorg")).toEqual({ type: "reorg", fromBlock: 21 });
    b.ws.close();
  });

  test("bad requests and the subscription limit answer with error", async () => {
    const c = await connect("10.3.0.3");
    c.ws.send("not json");
    c.ws.send(JSON.stringify({ op: "subscribe", channels: ["everything"] }));
    c.ws.send(
      JSON.stringify({
        op: "subscribe",
        channels: Array.from(
          { length: 51 },
          (_, i) => `trades:0x${i.toString(16).padStart(40, "0")}`,
        ),
      }),
    );
    expect(await until(() => c.got.filter((m) => m.type === "error").length === 3)).toBe(true);
    expect(c.got.filter((m) => m.type === "error").map((m) => m.code)).toEqual([
      "BAD_REQUEST",
      "BAD_REQUEST",
      "RATE_LIMITED",
    ]);
    c.ws.close();
  });

  test("one connection more than an IP may have is refused; closing frees a slot", async () => {
    const max = STREAM_LIMITS.perIp;
    const open = await Promise.all(Array.from({ length: max }, () => connect("10.3.0.9")));
    await expect(connect("10.3.0.9")).rejects.toThrow("refused");
    open[0]?.ws.close();
    expect(await until(() => hub.size < max)).toBe(true);
    const again = await connect("10.3.0.9");
    for (const o of [...open, again]) o.ws.close();
  });

  test("an unknown or malformed key is refused at the upgrade with 401; a valid key connects", async () => {
    for (const bad of [`cls_${"a".repeat(43)}`, "garbage"]) {
      const r = await fetch(`http://127.0.0.1:${server.port}/v1/stream`, {
        headers: {
          "x-real-ip": "10.3.1.1",
          authorization: `Bearer ${bad}`,
          upgrade: "websocket",
          connection: "Upgrade",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
        },
      });
      expect(r.status).toBe(401);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe("API_KEY_INVALID");
    }
    const { key } = await keys.create("10.3.1.2");
    const k = await connect("10.3.1.1", { authorization: `Bearer ${key}` });
    k.ws.send(JSON.stringify({ op: "subscribe", channels: ["pool"] }));
    k.ws.send("x");
    expect(await until(() => k.got.some((m) => m.code === "BAD_REQUEST"))).toBe(true);
    k.ws.close();
  });

  test("the upgrade is rate limited like any request, with Retry-After", async () => {
    const hdr = {
      "x-real-ip": "10.3.2.1",
      upgrade: "websocket",
      connection: "Upgrade",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      "sec-websocket-version": "13",
    };
    let last: Response | undefined;
    for (let i = 0; i < 125; i++) {
      last = await fetch(`http://127.0.0.1:${server.port}/v1/stream`, { headers: hdr });
      if (last.status === 429) break;
    }
    expect(last?.status).toBe(429);
    expect(Number(last?.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  test("a key offered as the subprotocol cls.<key> connects and the fixed subprotocol is echoed; a bad one is refused", async () => {
    const { key } = await keys.create("10.3.3.2");
    const ok = await new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(url, {
        protocols: ["closari.v1", `cls.${key}`],
        headers: { "x-real-ip": "10.3.3.1" },
      } as never);
      ws.onopen = () => resolve(ws);
      ws.onerror = () => reject(new Error("refused"));
    });
    expect(ok.protocol).toBe("closari.v1");
    // Closing and opening in the same tick crashes Bun 1.4.2: wait for the close.
    await new Promise<void>((r) => {
      ok.onclose = () => r();
      ok.close();
    });
    await expect(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(url, {
          protocols: ["closari.v1", `cls.${"a".repeat(43)}`],
          headers: { "x-real-ip": "10.3.3.1" },
        } as never);
        ws.onopen = resolve;
        ws.onerror = () => reject(new Error("refused"));
      }),
    ).rejects.toThrow("refused");
  });

  test("after the LISTEN backend is terminated, notifications resume and a gap reorg is sent", async () => {
    const d = await connect("10.3.4.1");
    d.ws.send(JSON.stringify({ op: "subscribe", channels: ["pool"] }));
    await synced(d.ws, d.got);
    const killed = await t.sql<{ ok: boolean }[]>`
      select pg_terminate_backend(pid) as ok from pg_stat_activity
      where query ilike 'listen %' and pid <> pg_backend_pid() and datname = current_database()`;
    expect(killed.length).toBeGreaterThan(0);
    expect(await until(() => d.got.some((m) => m.type === "reorg"), 8_000)).toBe(true);
    expect(d.got.find((m) => m.type === "reorg")).toMatchObject({ type: "reorg" });
    await t.sql`select pg_notify('closari', ${JSON.stringify(POOL)})`;
    expect(await until(() => d.got.some((m) => m.type === "pool"), 5_000)).toBe(true);
    d.ws.close();
  });

  /** A second hub and server over the same database, for tests that change the hub's options. */
  async function other(
    opts: ConstructorParameters<typeof StreamHub>[1],
    start = true,
    logs: string[] = [],
  ) {
    const deps = testDeps(
      t.sql,
      { log: (_l: string, m: string) => void logs.push(m) },
      { DATABASE_URL: t.url },
    );
    installAccess(deps);
    const h = new StreamHub(deps, opts);
    if (start) await h.start();
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req, s2) {
        const r = await streamUpgrade(req, s2, deps, h);
        return r === null ? new Response("no", { status: 404 }) : r;
      },
      websocket: h.websocket(),
    });
    return { h, srv, u: `ws://127.0.0.1:${srv.port}/v1/stream` };
  }

  test("the watchdog's ping goes through Postgres and comes back over the LISTEN connection", async () => {
    const o = await other({ pingMs: 100, heartbeatMs: 60_000 });
    try {
      const hub = o.h as unknown as { gen: number; lastPing: number };
      const { gen, lastPing: placed } = hub; // its time is that of the LISTEN until a ping is back
      expect(await until(() => hub.lastPing > placed, 5_000)).toBe(true);
      expect(hub.gen).toBe(gen); // over the same connection
    } finally {
      await o.h.stop();
      o.srv.stop(true);
    }
  });

  test("after forced re-listens every notification is delivered once, with one gap reorg", async () => {
    // A long gap interval: the first gap goes out at once, later ones wait for its end (after this test).
    const o = await other({
      pingMs: 300,
      pingTimeoutMs: 1,
      heartbeatMs: 60_000,
      gapEveryMs: 600_000,
    });
    const hub = o.h as unknown as {
      gen: number;
      resubscribing: boolean;
      pinger: ReturnType<typeof setInterval>;
      retryTimer: ReturnType<typeof setTimeout> | undefined;
    };
    try {
      const got: Record<string, unknown>[] = [];
      const ws = new WebSocket(o.u, { headers: { "x-real-ip": "10.6.0.1" } } as never);
      ws.onmessage = (e) => got.push(JSON.parse(String(e.data)));
      await new Promise((r) => {
        ws.onopen = r;
      });
      ws.send(JSON.stringify({ op: "subscribe", channels: ["pool"] }));
      await synced(ws, got);
      const gen0 = hub.gen;
      await t.sql`select pg_terminate_backend(pid) from pg_stat_activity
        where query ilike 'listen %' and pid <> pg_backend_pid() and datname = current_database()`;
      expect(await until(() => hub.gen >= gen0 + 3, 10_000)).toBe(true); // several watchdog re-listens
      clearInterval(hub.pinger);
      expect(await until(() => !hub.resubscribing, 5_000)).toBe(true);
      clearTimeout(hub.retryTimer);
      expect(await until(() => got.some((m) => m.type === "reorg"), 5_000)).toBe(true);
      // The block-7 notification, then a block-8 marker: one connection delivers in order, so once the marker is
      // here a duplicate of the first would be too.
      await t.sql`select pg_notify('closari', ${JSON.stringify(POOL)})`;
      await t.sql`select pg_notify('closari', ${JSON.stringify({ ...POOL, block: 8 })})`;
      expect(await until(() => got.some((m) => m.type === "pool" && m.block === 8), 5_000)).toBe(
        true,
      );
      expect(got.filter((m) => m.type === "pool" && m.block === 7)).toHaveLength(1);
      expect(got.filter((m) => m.type === "pool" && m.block === 8)).toHaveLength(1);
      // Later gaps wait for the interval's end (merging is covered by the unit tests): one is here now.
      expect(got.filter((m) => m.type === "reorg")).toHaveLength(1);
      await new Promise<void>((r) => {
        ws.onclose = () => r();
        ws.close();
      });
    } finally {
      await o.h.stop();
      o.srv.stop(true);
    }
  });

  test("a market's day that the database does not give in time: the message is dropped, and the gap is logged and announced", async () => {
    const logs: string[] = [];
    const o = await other({ dateTimeoutMs: 200, heartbeatMs: 60_000 }, true, logs);
    const blocker = await t.sql.reserve();
    try {
      const got: Record<string, unknown>[] = [];
      const ws = new WebSocket(o.u, { headers: { "x-real-ip": "10.6.3.1" } } as never);
      ws.onmessage = (e) => got.push(JSON.parse(String(e.data)));
      await new Promise((r) => {
        ws.onopen = r;
      });
      await blocker`begin`;
      await blocker`lock table markets in access exclusive mode`; // every read of it waits
      const market = { type: "market", market: S.m0, block: 500, state: "TRADING" };
      await t.sql`select pg_notify('closari', ${JSON.stringify(market)})`;
      expect(await until(() => got.some((m) => m.type === "reorg"), 5_000)).toBe(true);
      expect(got).toEqual([{ type: "reorg", fromBlock: 436 }]);
      expect(logs).toEqual([
        "stream: a market's day could not be read; the message is dropped",
        "stream notifications may have been missed: a market message was dropped",
      ]);
      await new Promise<void>((r) => {
        ws.onclose = () => r();
        ws.close();
      });
    } finally {
      await blocker`rollback`;
      blocker.release();
      await o.h.stop();
      o.srv.stop(true);
    }
  });

  test("a client that never reads is terminated for backpressure and its slot is freed by Bun's close callback", async () => {
    const o = await other({ backpressureBytes: 65_536 }, false);
    const sock = net.connect(o.srv.port as number, "127.0.0.1");
    try {
      await new Promise<void>((resolve, reject) => {
        sock.once("error", reject);
        sock.once("data", (d) =>
          String(d).includes("101") ? resolve() : reject(new Error("no upgrade")),
        );
        sock.write(
          "GET /v1/stream HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nX-Real-IP: 10.6.1.1\r\n\r\n",
        );
      });
      const payload = Buffer.from(JSON.stringify({ op: "subscribe", channels: ["pool"] }));
      // A masked text frame (all-zero mask key).
      sock.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length, 0, 0, 0, 0]), payload]));
      sock.pause(); // from here on the client reads nothing
      expect(await until(() => o.h.size === 1)).toBe(true);
      const conns = (o.h as unknown as { conns: Set<{ data: { subs: Set<string> } }> }).conns;
      expect(await until(() => [...conns].some((c) => c.data.subs.has("pool")))).toBe(true);
      const big = {
        type: "pool",
        block: 1,
        freeCash: "x".repeat(60_000),
        reserved: "0",
        navInstant: "0",
        navDeposit: "0",
        totalSupply: "0",
      };
      // Flood until the connection is terminated for backpressure (its slot goes with Bun's close callback).
      for (let i = 0; i < 20_000; i++) {
        await o.h.dispatch(big as never);
        if (i % 50 === 0) await Bun.sleep(1);
        if (i > 100 && i % 50 === 0 && (await until(() => o.h.size !== 1, 20))) break;
      }
      expect(await until(() => o.h.size === 0, 5_000)).toBe(true);
      expect(o.h.admit("10.6.1.1", null)).toBeNull();
    } finally {
      sock.destroy();
      o.srv.stop(true);
    }
  });

  /**
   * A TCP relay to the test Postgres. It can be taken down (every connection cut, new ones refused) or fall silent
   * (its clients' connections stay open, new ones are accepted, and nothing passes any more: no byte, no close).
   * `start` serves new connections again.
   */
  async function pgProxy(target: URL) {
    const clients = new Set<net.Socket>();
    /** The connection to Postgres behind each client that is being relayed. */
    const relayed = new Map<net.Socket, net.Socket>();
    let state: "up" | "down" | "silent" = "up";
    const server = net.createServer((c) => {
      if (state === "down") {
        c.destroy();
        return;
      }
      clients.add(c);
      c.on("error", () => {});
      c.on("close", () => {
        clients.delete(c);
        relayed.get(c)?.destroy();
      });
      if (state === "silent") {
        c.resume();
        return;
      }
      const u = net.connect(Number(target.port || 5432), target.hostname);
      relayed.set(c, u);
      u.on("error", () => {});
      u.on("close", () => {
        if (relayed.delete(c)) c.destroy();
      });
      c.pipe(u);
      u.pipe(c);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const cut = () => {
      state = "down";
      for (const x of [...relayed.values(), ...clients]) x.destroy();
    };
    return {
      port: (server.address() as net.AddressInfo).port,
      stop: cut,
      silence() {
        state = "silent";
        for (const [c, u] of [...relayed]) {
          relayed.delete(c); // its client is not told
          u.unpipe(c);
          c.unpipe(u);
          c.resume();
          u.destroy();
        }
      },
      start() {
        state = "up";
      },
      close: () =>
        new Promise<void>((r) => {
          cut();
          server.close(() => r());
        }),
    };
  }

  /** A hub that listens through a relay, with one client on `pool`. Its queries use the relay too, unless `direct`. */
  async function relayed(opts: ConstructorParameters<typeof StreamHub>[1], direct?: Sql) {
    const proxy = await pgProxy(new URL(t.url));
    const u = new URL(t.url);
    u.hostname = "127.0.0.1";
    u.port = String(proxy.port);
    const h = openDb(u.toString(), { max: 2, app: "closari-test-proxy" });
    const logs: string[] = [];
    const deps = testDeps(
      direct ?? h.sql,
      { log: (_l: string, m: string) => void logs.push(m) },
      { DATABASE_URL: u.toString() },
    );
    const hub = new StreamHub(deps, { heartbeatMs: 60_000, gapEveryMs: 0, ...opts });
    const got: Record<string, unknown>[] = [];
    const ws = {
      data: { ip: "10.6.2.1", keyHash: null, subs: new Set(["pool"]) },
      getBufferedAmount: () => 0,
      send: (x: string) => void got.push(JSON.parse(x)),
      close() {},
      terminate() {},
    };
    const stop = async () => {
      await hub.stop();
      await h.close().catch(() => {});
      await proxy.close();
    };
    try {
      await hub.start();
    } catch (e) {
      await stop();
      throw e;
    }
    hub.open(ws as never);
    return {
      proxy,
      got,
      logs,
      stop,
      /** Sent from the test's own (direct) connection. */
      notify: (block: number) =>
        t.sql`select pg_notify('closari', ${JSON.stringify({ ...POOL, block })})`,
      pools: () => got.filter((m) => m.type === "pool").map((m) => m.block as number),
      reorgs: () => got.filter((m) => m.type === "reorg"),
      failed: () => logs.filter((l) => l === "stream re-listen failed").length,
    };
  }

  test("Postgres goes away during a forced re-listen: the re-listen is retried and notifications resume", async () => {
    const r = await relayed({ pingMs: 100, pingTimeoutMs: 400, stopTimeoutMs: 200 });
    try {
      await r.notify(1);
      expect(await until(() => r.pools().includes(1), 5_000)).toBe(true);
      r.proxy.stop(); // the LISTEN connection is cut and Postgres cannot be reached
      expect(await until(() => r.failed() >= 3, 15_000)).toBe(true);
      r.proxy.start();
      // Notifications sent until one arrives through the hub.
      let block = 100;
      const end = Date.now() + 20_000;
      while (!r.pools().some((b) => b >= 100) && Date.now() < end) {
        await r.notify(block++);
        await until(() => r.pools().some((b) => b >= 100), 200);
      }
      expect(r.pools().some((b) => b >= 100)).toBe(true);
      expect(r.got.some((m) => m.type === "reorg")).toBe(true); // the gap after the re-listen
    } finally {
      await r.stop();
    }
  }, 120_000);

  test("Postgres goes away and comes back, with the default limits: the LISTEN is back within seconds and one gap is announced", async () => {
    const r = await relayed({});
    try {
      await r.notify(1_000);
      expect(await until(() => r.pools().includes(1_000), 5_000)).toBe(true);
      r.proxy.stop();
      expect(await until(() => r.failed() >= 3, 12_000)).toBe(true);
      await r.notify(1_001); // nobody listens: this one is lost
      expect(r.reorgs()).toEqual([]);
      r.proxy.start();
      expect(await until(() => r.reorgs().length > 0, 8_000)).toBe(true);
      await r.notify(1_002);
      expect(await until(() => r.pools().includes(1_002), 5_000)).toBe(true);
      expect(r.pools()).toEqual([1_000, 1_002]);
      expect(r.reorgs()).toEqual([{ type: "reorg", fromBlock: 936 }]);
    } finally {
      await r.stop();
    }
  }, 120_000);

  test("the LISTEN connection dies in silence: the watchdog ends it, and a new one listens with one gap announced", async () => {
    // The pings are sent past the relay, so only the LISTEN connection is dead.
    const r = await relayed({ pingMs: 500, pingTimeoutMs: 3_000 }, t.sql);
    try {
      await r.notify(1_000);
      expect(await until(() => r.pools().includes(1_000), 5_000)).toBe(true);
      r.proxy.silence();
      await r.notify(1_001); // lost: its connection still looks open
      expect(await until(() => r.failed() >= 1, 15_000)).toBe(true); // a new one gets no answer either
      expect(r.reorgs()).toEqual([]);
      r.proxy.start();
      expect(await until(() => r.reorgs().length > 0, 8_000)).toBe(true);
      await r.notify(1_002);
      expect(await until(() => r.pools().includes(1_002), 5_000)).toBe(true);
      expect(r.pools()).toEqual([1_000, 1_002]);
      expect(r.reorgs()).toEqual([{ type: "reorg", fromBlock: 936 }]);
      expect(r.logs[0]).toBe("the stream's LISTEN connection received no ping: listening again");
    } finally {
      await r.stop();
    }
  }, 120_000);
});
