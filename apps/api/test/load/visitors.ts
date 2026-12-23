// A load test of about a minute, by hand and not in CI: visitors with a stream and a busy ticket each, one trade a second.
//
//   TEST_DATABASE_URL=postgres://... bun run api:load
//   VISITORS=300 SECONDS=30 RPC_LIMIT=8 ONE_ADDRESS=10 bun run api:load
//
// The API is a process of its own, as on the host. Its RPC is anvil behind a proxy that counts the requests, answers after
// RPC_DELAY_MS, and with RPC_LIMIT refuses (429) whatever goes beyond so many a second.
import { join } from "node:path";
import { iLMSRMarketAbi } from "@closari/core";
import { send, usdgAbi } from "@closari/indexer/testing";
import { acct } from "@closari/keeper/anvil";
import type { Address } from "viem";
import { startStack } from "../stack.ts";

const num = (k: string, d: number) => Number(process.env[k] ?? d);
const VISITORS = num("VISITORS", 50);
const SECONDS = num("SECONDS", 60);
const RPC_DELAY_MS = num("RPC_DELAY_MS", 80);
const RPC_LIMIT = num("RPC_LIMIT", 0);
/** So many of the visitors share one address, like an office. */
const ONE_ADDRESS = num("ONE_ADDRESS", 0);
const API_PORT = num("LOAD_API_PORT", 18_629);
const CHAIN_PORT = num("LOAD_RPC_PORT", 18_602);
/** Another build of the API, to compare with. */
const API_MAIN = process.env.LOAD_API_MAIN ?? join(import.meta.dir, "../../src/main.ts");
const API = `http://127.0.0.1:${API_PORT}`;
/** What an open trading page asks for (measured on the site): a quote every 3 s, 4 histories and 2 status a minute. */
const QUOTE_EVERY_MS = 3_000;
const HISTORY_EVERY_MS = 15_000;
const STATUS_EVERY_MS = 30_000;

const pct = (xs: number[], p: number) =>
  Math.round(
    [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))] ?? 0,
  );

/** Counts what the API asks its RPC for. */
function countingRpc(upstream: string) {
  const s = { requests: 0, calls: 0, refused: 0, peak: 0, methods: {} as Record<string, number> };
  let second = 0;
  let inSecond = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    async fetch(req) {
      const body = await req.text();
      const now = Math.floor(Date.now() / 1_000);
      if (now !== second) [second, inSecond] = [now, 0];
      inSecond += 1;
      s.requests += 1;
      s.peak = Math.max(s.peak, inSecond);
      const all = [JSON.parse(body)].flat() as { method: string }[];
      s.calls += all.length;
      for (const c of all) s.methods[c.method] = (s.methods[c.method] ?? 0) + 1;
      await Bun.sleep(RPC_DELAY_MS);
      if (RPC_LIMIT && inSecond > RPC_LIMIT) {
        s.refused += 1;
        return new Response("too many requests", { status: 429 });
      }
      const r = await fetch(upstream, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      return new Response(await r.text(), { headers: { "content-type": "application/json" } });
    },
  });
  const reset = () => Object.assign(s, { requests: 0, calls: 0, refused: 0, peak: 0, methods: {} });
  return { url: `http://127.0.0.1:${server.port}`, s, reset, stop: () => server.stop(true) };
}

/** The memory of a process in MB, as the system sees it. */
async function memoryMb(pid: number): Promise<number> {
  const run = async (cmd: string[]) =>
    new Response(Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" }).stdout).text();
  if (process.platform === "win32") {
    const line = await run(["tasklist", "/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]);
    return Math.round(Number((line.split('","').at(-1) ?? "").replace(/\D/g, "")) / 1_024);
  }
  return Math.round(Number(await run(["ps", "-o", "rss=", "-p", String(pid)])) / 1_024);
}

const stack = await startStack(CHAIN_PORT);
const rpc = countingRpc(stack.chain.rpc);
const api = Bun.spawn([process.execPath, "run", API_MAIN], {
  env: {
    ...process.env,
    DATABASE_URL: stack.t.url,
    RPC_URL: rpc.url,
    FACTORY_ADDRESS: stack.factory,
    API_PORT: String(API_PORT),
    RELAY_ENABLED: "false",
  },
  stdout: "ignore",
  stderr: "inherit",
});
let going = true;
try {
  for (let i = 0; ; i++) {
    if (
      await fetch(`${API}/v1/geo`).then(
        (r) => r.ok,
        () => false,
      )
    )
      break;
    if (i > 100 || api.exitCode !== null) throw new Error("the API does not start");
    await Bun.sleep(100);
  }
  const markets = stack.markets.slice(0, 9);
  const idleMb = await memoryMb(api.pid);
  rpc.reset();

  const took: Record<string, number[]> = { quote: [], history: [], status: [] };
  const answers: Record<string, number> = {};
  const ages: number[] = [];
  let messages = 0;
  let streams = 0;
  let streamsRefused = 0;
  const ask = async (what: string, path: string, ip: string) => {
    const t = performance.now();
    const r = await fetch(`${API}${path}`, { headers: { "x-real-ip": ip } }).catch(() => null);
    const body = r ? await r.text() : "";
    took[what]?.push(performance.now() - t);
    const key = `${what} ${r?.status ?? "no answer"}`;
    answers[key] = (answers[key] ?? 0) + 1;
    return r?.ok ? (JSON.parse(body) as { data: { blockTs?: number } }).data : null;
  };
  let chainNow = 0;
  const visitor = async (i: number) => {
    const ip = i < ONE_ADDRESS ? "198.51.100.1" : `10.201.${i >> 8}.${i & 255}`;
    await Bun.sleep(Math.random() * QUOTE_EVERY_MS);
    const market = markets[i % markets.length] as Address;
    const ws = new WebSocket(`ws://127.0.0.1:${API_PORT}/v1/stream`, {
      headers: { "x-real-ip": ip },
    } as never);
    ws.onopen = () => {
      streams += 1;
      const channels = [`prices:${market}`, `trades:${market}`, "pool"];
      ws.send(JSON.stringify({ op: "subscribe", channels }));
    };
    ws.onmessage = () => {
      messages += 1;
    };
    ws.onerror = () => {
      streamsRefused += 1;
    };
    const every = async (ms: number, f: () => Promise<unknown>) => {
      await Bun.sleep(Math.random() * ms);
      while (going) {
        const t = Date.now();
        await f();
        await Bun.sleep(Math.max(0, ms - (Date.now() - t)));
      }
    };
    await Promise.all([
      every(QUOTE_EVERY_MS, async () => {
        // People type different amounts.
        const shares = (1 + Math.floor(Math.random() * 40)) * 500_000;
        const q = await ask(
          "quote",
          `/v1/markets/${market}/quote?outcome=${i % 2}&shares=${shares}&side=buy`,
          ip,
        );
        if (q?.blockTs) ages.push(Math.max(0, chainNow - q.blockTs));
      }),
      every(HISTORY_EVERY_MS, () =>
        ask("history", `/v1/markets/${market}/history?interval=1m`, ip),
      ),
      every(STATUS_EVERY_MS, () => ask("status", "/v1/status", ip)),
    ]);
    ws.close();
  };

  for (const m of markets)
    await send(stack.chain, acct(6), stack.usdg, usdgAbi, "approve", [m, 2n ** 255n]);
  const started = Date.now();
  const cpu0 = performance.now();
  let trades = 0;
  const trading = (async () => {
    while (going) {
      const t = Date.now();
      const m = markets[trades % markets.length] as Address;
      await send(stack.chain, acct(6), m, iLMSRMarketAbi, "buy", [
        trades % 2,
        1_000_000n,
        2n ** 255n,
        2n ** 63n,
        "0x0000000000000000000000000000000000000000",
      ]);
      chainNow = Number((await stack.chain.client.getBlock()).timestamp);
      trades += 1;
      await stack.ix.tick();
      await Bun.sleep(Math.max(0, 1_000 - (Date.now() - t)));
    }
  })();
  const visitors = Array.from({ length: VISITORS }, (_, i) => visitor(i));
  let peakMb = 0;
  let connections = 0;
  while (Date.now() - started < SECONDS * 1_000) {
    peakMb = Math.max(peakMb, await memoryMb(api.pid));
    const [c] = await stack.t.sql<{ n: number }[]>`
      select count(*)::int as n from pg_stat_activity
      where datname = current_database() and application_name like 'closari-api%' and pid <> pg_backend_pid()`;
    connections = Math.max(connections, c?.n ?? 0);
    await Bun.sleep(2_000);
  }
  const seconds = (performance.now() - cpu0) / 1_000;
  going = false;
  await Promise.all([...visitors, trading]);

  const per = (n: number) => (n / seconds).toFixed(1);
  console.log(
    `\n${VISITORS} visitors (${ONE_ADDRESS} behind one address), ${Math.round(seconds)} s, ${trades} trades`,
  );
  for (const [what, xs] of Object.entries(took))
    console.log(
      `  ${what.padEnd(8)} ${String(xs.length).padStart(6)}   p50 ${pct(xs, 0.5)} ms   p95 ${pct(xs, 0.95)} ms   p99 ${pct(xs, 0.99)} ms`,
    );
  console.log("  answers ", answers);
  console.log(`  a quote is at most ${Math.max(0, ...ages)} s behind the chain's newest block`);
  console.log(`  streams  ${streams} open, ${streamsRefused} refused, ${messages} messages`);
  console.log(
    `  RPC      ${per(rpc.s.requests)} requests/s (peak ${rpc.s.peak} in a second), ${per(rpc.s.calls)} calls/s, ${rpc.s.refused} refused`,
    rpc.s.methods,
  );
  console.log(
    `  API      ${idleMb} MB idle, ${peakMb} MB at most; ${connections} database connections`,
  );
} finally {
  going = false;
  api.kill();
  await api.exited;
  // CPU of the API over its whole life.
  const u = api.resourceUsage();
  if (u) console.log(`  API CPU  ${(Number(u.cpuTime.total) / 1e6).toFixed(1)} s in all`);
  rpc.stop();
  await stack.stop();
}
