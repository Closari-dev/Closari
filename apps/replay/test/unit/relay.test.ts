// The relay against a small JSON-RPC server on this machine.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openCache } from "../../src/collect.ts";
import { keyOf, type Relay, startRelay } from "../../src/relay.ts";

type Request = { id: number; method: string; params: unknown[] };
let asked: Request[] = [];
/** What the node does with the next calls: an HTTP status, or a JSON-RPC error. After that it answers. */
let failures: (number | { code: number; message: string })[] = [];
const node = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = (await req.json()) as Request;
    asked.push(body);
    const f = failures.shift();
    if (typeof f === "number") return new Response("", { status: f });
    if (f) return Response.json({ jsonrpc: "2.0", id: body.id, error: f });
    const result = body.method === "eth_getCode" ? "0x6001" : `answer ${asked.length}`;
    return Response.json({ jsonrpc: "2.0", id: body.id, result });
  },
});
afterAll(() => node.stop(true));

let dir: string;
let relays: Relay[] = [];
let log: string[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "closari-relay-"));
  [asked, failures, log] = [[], [], []];
});
afterEach(async () => {
  await Promise.all(relays.map((r) => r.stop()));
  relays = [];
  rmSync(dir, { recursive: true, force: true });
});
function relay(maxCalls = 100): Relay {
  const cache = openCache(join(dir, "answers.jsonl"));
  const rpc = `http://127.0.0.1:${node.port}/secret-key`;
  const r = startRelay({ rpc, cache, maxCalls, pauseMs: 0, retryMs: 1, log: (l) => log.push(l) });
  relays.push(r);
  return r;
}
async function call(r: Relay, method: string, ...params: unknown[]) {
  const res = await fetch(r.url, {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
  });
  return (await res.json()) as { id: number; result?: unknown; error?: { message: string } };
}

describe("the relay", () => {
  test("keeps an answer about a past block, over runs as well, and counts only what it asked", async () => {
    const r = relay();
    const slot = ["eth_getStorageAt", "0xabc", "0x1", "0x64"] as const;
    expect(await call(r, ...slot)).toEqual({ jsonrpc: "2.0", id: 7, result: "answer 1" } as never);
    expect((await call(r, ...slot)).result).toBe("answer 1");
    expect((await call(r, "eth_getStorageAt", "0xabc", "0x1", "0x65")).result).toBe("answer 2");
    expect(r.calls()).toBe(2);
    await r.stop();
    const again = relay();
    expect(again.calls()).toBe(2);
    expect((await call(again, ...slot)).result).toBe("answer 1");
    expect(asked).toHaveLength(2);
  });

  test("a block named by its hash, as forge does it", async () => {
    const r = relay();
    const at = (blockHash: string) => ({ blockHash, requireCanonical: false });
    for (let i = 0; i < 2; i++) await call(r, "eth_getStorageAt", "0xabc", "0x1", at("0x11"));
    await call(r, "eth_getStorageAt", "0xabc", "0x1", at("0x22"));
    for (let i = 0; i < 2; i++) await call(r, "eth_getAccountInfo", "0xabc", at("0x11"));
    expect(r.calls()).toBe(3);
  });

  test("a method that the node does not have costs one call in all runs", async () => {
    failures = [{ code: -32601, message: "the method does not exist" }];
    const r = relay();
    for (const a of ["0xabc", "0xdef"])
      expect((await call(r, "eth_getAccountInfo", a, "0x64")).error?.message).toContain(
        "does not exist",
      );
    expect(r.calls()).toBe(1);
    expect(r.refused()).toBeNull();
    await r.stop();
    await call(relay(), "eth_getAccountInfo", "0x123", "0x64");
    expect(asked).toHaveLength(1);
  });

  test("forge's question whether this is anvil costs nothing", async () => {
    const r = relay();
    expect((await call(r, "anvil_nodeInfo")).error?.message).toBe("this is not anvil");
    expect(r.calls()).toBe(0);
  });

  test("what can change is asked again", async () => {
    const r = relay();
    for (let i = 0; i < 2; i++) await call(r, "eth_getBalance", "0xabc", "latest");
    for (let i = 0; i < 2; i++) await call(r, "eth_blockNumber");
    expect(r.calls()).toBe(4);
  });

  test("a contract's code is asked for once, whatever the block", async () => {
    const r = relay();
    expect((await call(r, "eth_getCode", "0xAbC", "0x64")).result).toBe("0x6001");
    expect((await call(r, "eth_getCode", "0xabc", "0x99")).result).toBe("0x6001");
    expect(r.calls()).toBe(1);
  });

  test("the limit holds over all runs, and says so", async () => {
    const r = relay(2);
    await call(r, "eth_blockNumber");
    await call(r, "eth_blockNumber");
    const { error } = await call(r, "eth_blockNumber");
    expect(error?.message).toBe("the limit of 2 archive calls is reached");
    expect(r.refused()).toBe("the limit of 2 archive calls is reached");
    await r.stop();
    expect((await call(relay(2), "eth_blockNumber")).error).toBeDefined();
    expect(asked).toHaveLength(2);
  });

  test("a busy node is asked again, and every attempt counts", async () => {
    failures = [429, { code: -32005, message: "too many" }];
    const r = relay();
    expect((await call(r, "eth_blockNumber")).result).toBe("answer 3");
    expect(r.calls()).toBe(3);
    expect(log).toEqual([
      "archive RPC: HTTP 429, trying again in 0.001 s",
      "archive RPC: code -32005, trying again in 0.002 s",
    ]);
  });

  test("a node's error is passed on, not kept, and without its address", async () => {
    failures = [{ code: -32000, message: "missing trie node at http://node/secret-key" }];
    const r = relay();
    const { error } = await call(r, "eth_getStorageAt", "0xabc", "0x1", "0x64");
    expect(error?.message).toBe("missing trie node at <url>");
    expect((await call(r, "eth_getStorageAt", "0xabc", "0x1", "0x64")).result).toBe("answer 2");
    expect(readFileSync(join(dir, "answers.jsonl"), "utf8")).not.toContain("secret");
  });

  test("a batch, and many calls at once, one after the other", async () => {
    const r = relay();
    const batch = [1, 2, 3].map((id) => ({
      id,
      method: "eth_getBalance",
      params: ["0xabc", "0x64"],
    }));
    const res = await fetch(r.url, { method: "POST", body: JSON.stringify(batch) });
    expect(((await res.json()) as { id: number }[]).map((x) => x.id)).toEqual([1, 2, 3]);
    expect(r.calls()).toBe(1); // the same question three times
  });

  test("only answers that cannot change have a key", () => {
    expect(keyOf("eth_getBlockByNumber", ["latest", false])).toBeNull();
    expect(keyOf("eth_getBlockByNumber", ["0x64", false])).not.toBeNull();
    expect(keyOf("eth_sendRawTransaction", ["0x64"])).toBeNull();
    expect(keyOf("eth_gasPrice", [])).toBeNull();
  });
});
