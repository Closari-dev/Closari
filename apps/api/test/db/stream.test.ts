import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import { type IndexerCtx, ingestPage, installDerived, rewind } from "@closari/indexer";
import { SCENARIO as S, scenarioLogs, scenarioReader, testCtx } from "@closari/indexer/testing";
import { createApp } from "../../src/app.ts";
import { installAccess } from "../../src/deps.ts";
import type { KeyService } from "../../src/keys.ts";
import { StreamHub, streamUpgrade } from "../../src/stream.ts";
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
    const deps = testDeps(t.sql);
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

  test("subscribe, then receive trades and prices as the indexer commits; settlements; heartbeats", async () => {
    const a = await connect("10.3.0.1");
    a.ws.send(
      JSON.stringify({
        op: "subscribe",
        channels: [`trades:${S.m0}`, `prices:${S.m0}`, "settlements", "markets:2026-11-25"],
      }),
    );
    await Bun.sleep(100);
    await ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs: scenarioLogs() });
    expect(await until(() => a.got.filter((m) => m.type === "trade").length === 3)).toBe(true);
    expect(a.got.filter((m) => m.type === "prices").length).toBe(3);
    expect(a.got.filter((m) => m.type === "settlement").length).toBe(4);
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

  test("a fourth connection from one IP is refused; closing frees a slot", async () => {
    const open = [await connect("10.3.0.9"), await connect("10.3.0.9"), await connect("10.3.0.9")];
    await expect(connect("10.3.0.9")).rejects.toThrow("refused");
    open[0]?.ws.close();
    expect(await until(() => hub.size <= 2)).toBe(true);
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
    await Bun.sleep(100);
    const killed = await t.sql<{ ok: boolean }[]>`
      select pg_terminate_backend(pid) as ok from pg_stat_activity
      where query ilike 'listen %' and pid <> pg_backend_pid() and datname = current_database()`;
    expect(killed.length).toBeGreaterThan(0);
    expect(await until(() => d.got.some((m) => m.type === "reorg"), 8_000)).toBe(true);
    expect(d.got.find((m) => m.type === "reorg")).toMatchObject({ type: "reorg" });
    await t.sql`select pg_notify('closari', ${JSON.stringify({ type: "pool", block: 7, freeCash: "1", reserved: "0", navInstant: "1", navDeposit: "1", totalSupply: "1" })})`;
    expect(await until(() => d.got.some((m) => m.type === "pool"), 5_000)).toBe(true);
    d.ws.close();
  });
});
