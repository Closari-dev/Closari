// The smoke's real backend (`bun run site:e2e:real`): the M5a indexer and API instead of the stub.
//   18701  anvil: setupChain with `settledDay`, so the day before the smoke's day is final with a proof bundle.
//   18707  the test network's gateway, the RPC the site is built with.
//   18706  the M5a API (openApi, StreamHub, serveApi, as apps/api/src/main.ts runs them), with a relayer key
//          (anvil account 3, no role) and GEOFENCE_MODE=header.
//   18702  a loopback proxy standing in for the production nginx: it sets X-Real-IP, and the trusted country
//          header while geo blocking is switched on, and forwards HTTP and the stream to 18706. It also answers
//          POST /__control with the real mechanisms behind each switch: `geoBlocked` (the country header),
//          `relayEnabled` (the relay's database pause flag, through relay-state.ts's pauseRelay and resumeRelay
//          as `relay:pause` and `relay:resume` call them), `passDay` (the smoke's day ends on the chain and the
//          keeper settles it) and `relayRefuse` ("RELAY_FEE_CAP" restarts the API with MAX_FEE_GWEI=0, so the relayer's fee cap is below any base fee).
// The indexer runs continuously on a fresh database in the TimescaleDB test container (TEST_DATABASE_URL, as M5a's
// services tests). Prints READY; SIGINT or SIGTERM stops everything and drops the database. The database's name is
// kept in a state file in the OS temp folder until it is dropped: Playwright ends this process with a hard kill on
// Windows, so the next start drops that one database (and only it).
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadApiConfig, openApi } from "@closari/api";
import { freshDatabase, type TestDb } from "@closari/db/testing";
import { type Indexer, loadIndexerConfig, openIndexer } from "@closari/indexer";
import { keyOf } from "@closari/keeper/anvil";
import { stringifyLine } from "@closari/service";
import type { Server, ServerWebSocket } from "bun";
import { getAddress } from "viem";
import type { ApiDeps } from "../../../api/src/deps.ts";
import { serveApi } from "../../../api/src/serve.ts";
import { StreamHub } from "../../../api/src/stream.ts";
import { pauseRelay, resumeRelay } from "../../../api/src/trade/relay-state.ts";
import { setupChain } from "./chain-setup.ts";
import { startGateway } from "./gateway.ts";
import { MIN_GROSS, SMALL } from "./template.ts";

export const ANVIL_PORT = 18701;
export const API_PORT = 18702;
const INNER_PORT = 18706;
const HOST = "127.0.0.1";
const SITE = join(import.meta.dir, "..", "..");
/** The country the proxy reports while geo blocking is on: in core's block list. */
const BLOCKED_COUNTRY = "FR";
const COUNTRY_HEADER = "x-closari-country";
/** The database this stack created and has not dropped yet. */
const DB_STATE = join(tmpdir(), "closari-site-real-stack-db.json");
const TEST_DB_NAME = /^closari_t_[a-z0-9_]+$/;

function recordedDb(): string | null {
  try {
    const name = (JSON.parse(readFileSync(DB_STATE, "utf8")) as { name?: unknown }).name;
    return typeof name === "string" && TEST_DB_NAME.test(name) ? name : null;
  } catch {
    return null;
  }
}
const forgetDb = () => rmSync(DB_STATE, { force: true });

function envFactory(): string {
  const env = readFileSync(join(SITE, "env", "devnet", ".env.devnet"), "utf8");
  const m = env.match(/^VITE_CLOSARI_FACTORY=(0x[0-9a-fA-F]{40})\s*$/m);
  if (!m?.[1]) throw new Error("VITE_CLOSARI_FACTORY missing from env/devnet/.env.devnet");
  return getAddress(m[1]);
}

const quiet = (level: string, msg: string, fields?: Record<string, unknown>) => {
  if (level === "error") console.error(`${msg} ${stringifyLine(fields ?? {})}`);
};

type Api = { deps: ApiDeps; hub: StreamHub; server: ReturnType<typeof serveApi> };
async function startApi(env: Record<string, string>): Promise<Api> {
  const deps = await openApi(loadApiConfig(env), { log: quiet });
  const hub = new StreamHub(deps);
  await hub.start();
  const server = serveApi(deps, hub, { hostname: HOST, port: INNER_PORT });
  return { deps, hub, server };
}
async function stopApi(a: Api): Promise<void> {
  await a.hub.stop();
  a.server.stop(true);
  a.deps.stop();
  await a.deps.sql.end({ timeout: 5 });
}

let anvil: { stop(): Promise<void> } | null = null;
let db: TestDb | null = null;
let ix: Indexer | null = null;
let api: Api | null = null;
let proxy: Server<unknown> | null = null;
let gateway: Awaited<ReturnType<typeof startGateway>> | null = null;
let indexing = false;
let stopMonitor: (() => Promise<void>) | null = null;
let stopping = false;
async function stop(code: number): Promise<never> {
  if (!stopping) {
    stopping = true;
    indexing = false;
    proxy?.stop(true);
    gateway?.stop(true);
    if (api) await stopApi(api).catch(() => {});
    await stopMonitor?.().catch(() => {});
    await ix?.close().catch(() => {});
    if (db) {
      await db.drop().catch(() => {});
      forgetDb();
    }
    await anvil?.stop();
  }
  process.exit(code);
}
process.on("SIGINT", () => void stop(0));
process.on("SIGTERM", () => void stop(0));

type Up = { up: WebSocket | null; queue: (string | Buffer)[] };

try {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL is not set");
  // Another stack on these ports would still be using the recorded database: refuse before touching it.
  const busy = await fetch(`http://${HOST}:${API_PORT}/v1/geo`).then(
    () => true,
    () => false,
  );
  if (busy) throw new Error(`port ${API_PORT} already answers: another stack is running`);
  const chain = await setupChain(
    ANVIL_PORT,
    (a) => {
      anvil = a;
    },
    { settledDay: true, small: SMALL },
  );
  const expected = envFactory();
  if (getAddress(chain.factory) !== expected) {
    throw new Error(
      `DeployLocal factory ${chain.factory} differs from VITE_CLOSARI_FACTORY ${expected} in env/devnet/.env.devnet`,
    );
  }

  gateway = await startGateway(chain.chain, chain.factory);

  db = await freshDatabase();
  const t = db;
  // The previous run's database, if its process was killed before dropping it; then this run's is recorded.
  const stale = recordedDb();
  const name = new URL(t.url).pathname.slice(1);
  if (stale && stale !== name) await t.sql.unsafe(`drop database if exists ${stale} with (force)`);
  writeFileSync(DB_STATE, JSON.stringify({ name }));
  ix = await openIndexer(
    loadIndexerConfig({
      DATABASE_URL: t.url,
      RPC_URL: chain.rpc,
      FACTORY_ADDRESS: chain.factory,
      START_BLOCK: "1",
    }),
    { log: quiet },
  );
  const indexer = ix;
  // Caught up before the API starts (the proof bundle of the settled day included), then every 500 ms.
  for (let i = 0; i < 200; i++) {
    const r = await indexer.tick();
    if (r.cursor >= r.head) break;
  }
  stopMonitor = indexer.startMonitor();
  indexing = true;
  void (async () => {
    while (indexing) {
      await indexer.tick().catch((e: unknown) => {
        if (indexing) console.error(`indexer tick failed: ${e instanceof Error ? e.message : e}`);
      });
      await Bun.sleep(500);
    }
  })();

  const baseEnv: Record<string, string> = {
    DATABASE_URL: t.url,
    RPC_URL: chain.rpc,
    FACTORY_ADDRESS: chain.factory,
    API_HOST: HOST,
    API_PORT: String(INNER_PORT),
    RELAYER_PRIVATE_KEY: keyOf(3),
    RELAY_PUBLIC_TEST_ACCOUNTS: "true",
    GEOFENCE_MODE: "header",
    RELAY_MIN_GROSS: String(MIN_GROSS),
  };
  api = await startApi(baseEnv);

  const state = { geoBlocked: false, relayRefuse: null as string | null };
  // One control request at a time: an API restart must not overlap another.
  let gate: Promise<unknown> = Promise.resolve();
  async function control(body: Record<string, unknown>): Promise<void> {
    if (typeof body.geoBlocked === "boolean") state.geoBlocked = body.geoBlocked;
    if (typeof body.relayEnabled === "boolean") {
      if (body.relayEnabled) await resumeRelay(t.sql);
      else await pauseRelay(t.sql);
    }
    if (body.passDay === true) await chain.passDay();
    if ("relayRefuse" in body) {
      const want = body.relayRefuse === "RELAY_FEE_CAP" ? "RELAY_FEE_CAP" : null;
      if (body.relayRefuse !== null && want === null)
        throw new Error(`relayRefuse ${String(body.relayRefuse)} has no real mechanism`);
      if (want !== state.relayRefuse) {
        state.relayRefuse = want;
        if (api) await stopApi(api);
        api = null;
        api = await startApi(want ? { ...baseEnv, MAX_FEE_GWEI: "0" } : baseEnv);
      }
    }
  }

  const forwarded = (req: Request, peer: string): Headers => {
    const h = new Headers(req.headers);
    h.set("x-real-ip", peer);
    h.delete(COUNTRY_HEADER);
    if (state.geoBlocked) h.set(COUNTRY_HEADER, BLOCKED_COUNTRY);
    h.delete("host");
    return h;
  };

  proxy = Bun.serve<Up>({
    hostname: HOST,
    port: API_PORT,
    development: false,
    async fetch(req, srv) {
      const url = new URL(req.url);
      const peer = srv.requestIP(req)?.address ?? HOST;
      if (url.pathname === "/__control") {
        if (req.method !== "POST") return new Response(null, { status: 405 });
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const run = gate.then(() => control(body));
        gate = run.catch(() => {});
        try {
          await run;
          return Response.json({ ok: true, ...state });
        } catch (e) {
          return Response.json(
            { ok: false, error: e instanceof Error ? e.message : String(e) },
            { status: 500 },
          );
        }
      }
      await gate;
      const headers = forwarded(req, peer);
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const protocols = (req.headers.get("sec-websocket-protocol") ?? "")
          .split(",")
          .map((p) => p.trim())
          .filter(Boolean);
        const data: Up = { up: null, queue: [] };
        const up = new WebSocket(`ws://${HOST}:${INNER_PORT}${url.pathname}${url.search}`, {
          headers: Object.fromEntries(
            [...headers].filter(([k]) => !k.startsWith("sec-websocket") && k !== "upgrade"),
          ),
          protocols,
        } as unknown as string[]);
        const opened = await new Promise<boolean>((resolve) => {
          up.onopen = () => resolve(true);
          up.onerror = () => resolve(false);
          up.onclose = () => resolve(false);
        });
        if (!opened) return new Response("stream refused", { status: 503 });
        data.up = up;
        const ok = srv.upgrade(req, {
          data,
          headers: up.protocol ? { "Sec-WebSocket-Protocol": up.protocol } : undefined,
        });
        if (!ok) {
          up.close();
          return new Response("upgrade failed", { status: 400 });
        }
        return undefined;
      }
      const init: RequestInit = { method: req.method, headers, redirect: "manual" };
      if (req.method !== "GET" && req.method !== "HEAD") init.body = await req.arrayBuffer();
      try {
        return await fetch(`http://${HOST}:${INNER_PORT}${url.pathname}${url.search}`, init);
      } catch {
        return Response.json(
          { error: { code: "UPSTREAM_RPC", message: "the API is restarting" } },
          { status: 502 },
        );
      }
    },
    websocket: {
      open(ws: ServerWebSocket<Up>) {
        const up = ws.data.up;
        if (!up) return ws.close(1011, "no upstream");
        up.onmessage = (ev) => ws.send(ev.data as string);
        up.onclose = (ev) => {
          try {
            ws.close(ev.code === 1005 || ev.code === 1006 ? 1001 : ev.code, ev.reason);
          } catch {
            // already closed
          }
        };
        up.onerror = () => {};
        for (const m of ws.data.queue) up.send(m);
        ws.data.queue = [];
      },
      message(ws: ServerWebSocket<Up>, m: string | Buffer) {
        const up = ws.data.up;
        if (up && up.readyState === WebSocket.OPEN) up.send(m);
        else ws.data.queue.push(m);
      },
      close(ws: ServerWebSocket<Up>) {
        ws.data.up?.close();
      },
    },
  });

  console.log(`factory ${chain.factory}`);
  console.log(`api http://${HOST}:${API_PORT} (proxy) -> ${INNER_PORT}`);
  console.log("READY");
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  await stop(1);
}
