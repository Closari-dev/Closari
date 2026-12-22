// A JSON-RPC relay on this machine between forge and the archive RPC, for the fork replay. forge never sees the RPC's
// address. The relay sends one call at a time with a pause after it, counts every attempt over all runs, stops at a limit,
// and keeps every answer about a past block, so that a second run asks for nothing that is known.
import { safeErrorText } from "@closari/core";
import type { Cache } from "./collect.ts";

const ATTEMPTS = 6;
/** JSON-RPC codes with which nodes ask for patience: a rate limit, or a request that they could not handle in time. */
const BUSY = new Set([429, -32005, -32016, -32097]);
const NOT_FOUND = -32601;
/** The same by HTTP status, beside every 5xx: a timeout, or too many requests. */
const PATIENCE = new Set([408, 429]);

type Request = { id?: unknown; method?: unknown; params?: unknown };
type Body = { result?: unknown; error?: { code?: number; message?: string } };
type Answer = { result: unknown } | { error: { code: number; message: string } };

/** What an answer may be kept under; null when it can change. The code of a contract is the same in every block: it can only
 *  appear once, and an account without code is not kept that way. */
export function keyOf(method: string, params: readonly unknown[]): string | null {
  const hex = (x: unknown) => typeof x === "string" && /^0x[0-9a-f]+$/i.test(x);
  /** A past block by its number or, as forge asks, by its hash (EIP-1898); never "latest". */
  const block = (x: unknown) => {
    const { blockHash, blockNumber } = (x ?? {}) as { blockHash?: unknown; blockNumber?: unknown };
    return hex(x) || hex(blockHash) || hex(blockNumber);
  };
  switch (method) {
    case "eth_chainId":
    case "net_version":
      return method;
    case "eth_getCode":
      return block(params.at(-1)) ? `${method} ${String(params[0]).toLowerCase()}` : null;
    case "eth_getBlockByNumber":
      return hex(params[0]) ? `${method} ${JSON.stringify(params)}` : null;
    case "eth_getStorageAt":
    case "eth_getBalance":
    case "eth_getTransactionCount":
    case "eth_call":
      return block(params.at(-1)) ? `${method} ${JSON.stringify(params)}` : null;
    default:
      return null;
  }
}

export type Relay = {
  url: string;
  /** Calls to the archive RPC over all runs that share the cache. */
  calls: () => number;
  /** Why the relay refused a call, if it did. */
  refused: () => string | null;
  stop: () => Promise<void>;
};

export function startRelay(o: {
  rpc: string;
  cache: Cache;
  maxCalls: number;
  pauseMs: number;
  retryMs: number;
  log: (line: string) => void;
}): Relay {
  const { cache, log } = o;
  let calls = cache.get<number>("calls") ?? 0;
  let refused: string | null = null;
  const seen = new Set<string>();

  async function ask(method: string, params: readonly unknown[]): Promise<Answer> {
    for (let attempt = 1; ; attempt++) {
      if (calls >= o.maxCalls) {
        refused = `the limit of ${o.maxCalls} archive calls is reached`;
        return { error: { code: -32000, message: refused } };
      }
      calls += 1;
      cache.put("calls", calls);
      let why: string;
      try {
        const res = await fetch(o.rpc, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: calls, method, params }),
          signal: AbortSignal.timeout(30_000),
        });
        // A JSON-RPC body is an answer, whatever the HTTP status is: some nodes refuse a method with a 400.
        const body = (await res.json().catch(() => null)) as Body | null;
        await Bun.sleep(o.pauseMs);
        const error = body?.error;
        if (res.ok && body && !error) return { result: body.result ?? null };
        const patience = res.ok ? !body : PATIENCE.has(res.status) || res.status >= 500;
        if (!patience && !BUSY.has(error?.code ?? 0)) {
          // The node's own words, without anything that looks like an address of it.
          const said = error ? String(error.message) : `HTTP ${res.status}`;
          const message = safeErrorText({ shortMessage: said });
          refused = `the archive RPC refused ${method}: ${message}`;
          return { error: { code: error?.code ?? -32000, message } };
        }
        why = error ? `HTTP ${res.status}, code ${error.code}` : `HTTP ${res.status}`;
      } catch (e) {
        why = safeErrorText(e);
      }
      if (attempt === ATTEMPTS) {
        refused = `the archive RPC failed ${ATTEMPTS} times in a row on ${method} (${why})`;
        return { error: { code: -32000, message: refused } };
      }
      const wait = o.retryMs * 2 ** (attempt - 1);
      log(`archive RPC: ${method}: ${why}, trying again in ${wait / 1_000} s`);
      await Bun.sleep(wait);
    }
  }

  let queue: Promise<unknown> = Promise.resolve();
  /** One after the other: a question that waited may have been answered meanwhile. */
  function answer(method: string, params: readonly unknown[]): Promise<Answer> {
    // forge asks every node on this machine whether it is anvil, and for an account in one call where a node offers that.
    // Told that there is no such method, it goes on with the three calls that every node has.
    if (method.startsWith("anvil_") || method === "eth_getAccountInfo")
      return Promise.resolve({ error: { code: NOT_FOUND, message: "method not found" } });
    const turn = queue.then(async (): Promise<Answer> => {
      const key = keyOf(method, params);
      // An account without code can get some later: that answer is kept for its block only.
      const here = `${method} ${JSON.stringify(params)}`;
      const known = key === null ? undefined : (cache.get<Answer>(key) ?? cache.get<Answer>(here));
      if (known) return known;
      const a = await ask(method, params);
      const empty = method === "eth_getCode" && "result" in a && a.result === "0x";
      if (key !== null && "result" in a && a.result !== null) cache.put(empty ? here : key, a);
      if (method === "eth_getBlockByNumber" && !seen.has(String(params[0]))) {
        seen.add(String(params[0]));
        log(`block ${Number(params[0])}: ${calls} archive calls so far`);
      }
      return a;
    });
    queue = turn.catch(() => {});
    return turn;
  }

  const one = async (r: Request) => {
    const params = Array.isArray(r.params) ? r.params : [];
    return { jsonrpc: "2.0", id: r.id ?? null, ...(await answer(String(r.method), params)) };
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 255, // a queue of calls and their retries can take a while
    async fetch(req) {
      const body = (await req.json()) as Request | Request[];
      return Response.json(
        Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body),
      );
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    calls: () => calls,
    refused: () => refused,
    stop: () => server.stop(true),
  };
}
