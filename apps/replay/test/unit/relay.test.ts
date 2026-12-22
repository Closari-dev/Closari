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
let failures: (number | { code: number; message: string; status?: number })[] = [];
const node = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = (await req.json()) as Request;
    asked.push(body);
    const f = failures.shift();
    if (typeof f === "number") return new Response("", { status: f });
    if (f) {
      const { status = 200, ...error } = f;
      return Response.json({ jsonrpc: "2.0", id: body.id, error }, { status });
    }
    const code = body.params[0] === "0xempty" ? "0x" : "0x6001";
    const result = body.method === "eth_getCode" ? code : `answer ${asked.length}`;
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
    expect(r.calls()).toBe(2);
  });

  test("what forge can do without is answered here, and costs nothing", async () => {
    const r = relay();
    for (const method of ["eth_getAccountInfo", "anvil_nodeInfo", "anvil_metadata"])
      expect((await call(r, method, "0xabc", "0x64")).error).toEqual({
        code: -32601,
        message: "method not found",
      } as never);
    expect(r.calls()).toBe(0);
    expect(r.refused()).toBeNull();
  });

  test("a refusal in a JSON-RPC body is final, whatever the HTTP status", async () => {
    // As the archive RPC of chain 4663 answers for a method that it does not have.
    const message = "eth_foo is not available on this network. See https://docs.example/secret-key";
    failures = [{ status: 400, code: -32600, message }];
    const r = relay();
    expect((await call(r, "eth_foo")).error).toEqual({
      code: -32600,
      message: "eth_foo is not available on this network. See <url>",
    } as never);
    expect(r.calls()).toBe(1);
    expect(log).toEqual([]);
    expect(r.refused()).toStartWith("the archive RPC refused eth_foo: eth_foo is not available");
  });

  test("a refusal without a body is final too, except where the status asks for patience", async () => {
    failures = [401];
    const r = relay();
    expect((await call(r, "eth_blockNumber")).error?.message).toBe("HTTP 401");
    expect(r.calls()).toBe(1);
    failures = [503, { status: 429, code: -32600, message: "slow down" }];
    expect((await call(r, "eth_blockNumber")).result).toBe("answer 4");
    expect(r.calls()).toBe(4);
  });

  test("one that gives up says on which method", async () => {
    failures = Array(6).fill(503);
    const r = relay();
    const said = "the archive RPC failed 6 times in a row on eth_getBalance (HTTP 503)";
    expect((await call(r, "eth_getBalance", "0xabc", "0x64")).error?.message).toBe(said);
    expect(r.refused()).toBe(said);
    expect(r.calls()).toBe(6);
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

  test("an account without code is kept for its block only", async () => {
    const r = relay();
    for (const at of ["0x64", "0x64", "0x65"])
      expect((await call(r, "eth_getCode", "0xempty", at)).result).toBe("0x");
    expect(r.calls()).toBe(2);
    await call(r, "eth_getCode", "0xabc", "latest");
    expect(r.calls()).toBe(3);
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
      "archive RPC: eth_blockNumber: HTTP 429, trying again in 0.001 s",
      "archive RPC: eth_blockNumber: HTTP 200, code -32005, trying again in 0.002 s",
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
