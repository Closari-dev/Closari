// The pace in front of an RPC, against a node with the limit that Base's public node has.
import { afterAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, http } from "viem";
import { limited } from "../test/e2e/chain.ts";
import { paced, patient, startPace } from "./pace.ts";

type Call = { id: number; method: string; params?: unknown };
const stops: (() => unknown)[] = [];
afterAll(() => Promise.all(stops.map((stop) => stop())));
/** A node that answers with the request's own number, and what it was asked. */
function nodeOf(answer: (call: Call) => object = ({ id }) => ({ result: `0x${id.toString(16)}` })) {
  const seen: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const parsed = (await request.json()) as Call | Call[];
      const one = (call: Call) => {
        seen.push(call.method);
        return { jsonrpc: "2.0", id: call.id, ...answer(call) };
      };
      return Response.json(Array.isArray(parsed) ? parsed.map(one) : one(parsed));
    },
  });
  stops.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, seen };
}
const ask = async (url: string, body: unknown) =>
  (await fetch(url, { method: "POST", body: JSON.stringify(body) })).json();
const calls = (count: number): Call[] =>
  Array.from({ length: count }, (_, i) => ({ id: i + 1, method: "eth_getBalance" }));

describe("a node with a limit of 25 requests a second", () => {
  const start = (perSecond: number) => {
    const node = nodeOf();
    const gate = limited(node.url, 25);
    const pace = startPace(gate.rpc, perSecond, { pauseMs: 200 });
    stops.push(gate.stop, pace.stop);
    return { node, gate, pace };
  };

  test("refuses a part of a list by itself, and whoever takes that as it is has a hole", async () => {
    const { gate } = start(18);
    const answers = (await ask(gate.rpc, calls(40))) as { error?: object }[];
    expect(answers).toHaveLength(40);
    expect(answers.filter((a) => a.error)).toHaveLength(15);
  });

  test("answers everything behind the pace, however it is asked", async () => {
    const { gate, pace } = start(18);
    const [list, ...single] = await Promise.all([
      ask(pace.url, calls(40)),
      ...calls(20).map((call) => ask(pace.url, call)),
    ]);
    const all = list as { id: number; result: string }[];
    expect(all.map(({ id }) => id).sort((a, b) => a - b)).toEqual(calls(40).map(({ id }) => id));
    for (const { id, result } of all) expect(result).toBe(`0x${id.toString(16)}`);
    for (const [i, answer] of single.entries())
      expect(answer).toMatchObject({ id: i + 1, result: `0x${(i + 1).toString(16)}` });
    expect(gate.refused()).toBe(0);
  }, 20_000);

  test("too quick a pace is put right: only what was refused is asked again", async () => {
    const { node, gate, pace } = start(1_000);
    const all = (await ask(pace.url, calls(60))) as { error?: object }[];
    expect(all.filter((a) => a.error)).toEqual([]);
    expect(gate.refused()).toBeGreaterThan(0);
    // The node itself has seen each request once.
    expect(node.seen).toHaveLength(60);
  }, 20_000);

  test("viem reads through it", async () => {
    const { pace } = start(18);
    const client = createPublicClient({ transport: http(pace.url, { batch: { batchSize: 50 } }) });
    const address = `0x${"11".repeat(20)}` as const;
    const found = await Promise.all(calls(45).map(() => client.getBalance({ address })));
    // Each answer is the number of its request.
    expect(new Set(found).size).toBe(45);
  }, 20_000);
});

test("viem waits for a node that needs longer than its usual ten seconds", async () => {
  const url = "http://127.0.0.1:1";
  expect(patient(url)({}).config.timeout).toBe(120_000);
  expect(patient(url, { timeout: 5 })({}).config.timeout).toBe(5);
  // Every command goes this way, so that none gives up earlier than the others.
  const others = readdirSync(import.meta.dir)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && f !== "pace.ts")
    .filter((f) =>
      /import \{[^}]*\bhttp\b[^}]*\} from "viem"/.test(
        readFileSync(join(import.meta.dir, f), "utf8"),
      ),
    );
  expect(others).toEqual([]);
});

test("an error of the node is passed on and not asked again, and so is a refused transaction", async () => {
  const error = { code: 3, message: "execution reverted", data: "0x0cde7668" };
  const node = nodeOf(() => ({ error }));
  const pace = startPace(node.url, 1_000);
  stops.push(pace.stop);
  expect(await ask(pace.url, { id: 1, method: "eth_call" })).toMatchObject({ id: 1, error });
  expect(await ask(pace.url, { id: 2, method: "eth_sendRawTransaction" })).toMatchObject({ error });
  expect(node.seen).toEqual(["eth_call", "eth_sendRawTransaction"]);
});

test("a transaction whose answer was lost is never sent twice, and a read is asked again", async () => {
  let count = 0;
  const server = Bun.serve({
    port: 0,
    fetch: () => {
      count++;
      return new Response("the connection broke", { status: 503 });
    },
  });
  const pace = startPace(`http://127.0.0.1:${server.port}`, 1_000, { pauseMs: 1 });
  stops.push(pace.stop, () => server.stop(true));
  const sent = await ask(pace.url, { id: 1, method: "eth_sendRawTransaction" });
  expect(sent).toMatchObject({ id: 1, error: { message: "the RPC answers 503" } });
  expect(count).toBe(1);
  await ask(pace.url, { id: 2, method: "eth_call" });
  expect(count).toBe(9);
});

test("a node of this computer has no pace, any other has one, and only one for a command", () => {
  expect(paced("http://127.0.0.1:8545", {})).toBe("http://127.0.0.1:8545");
  expect(paced("https://rpc.example.org/v2/notakey", { RPC_PACE: "0" })).toStartWith("https://rpc");
  const own = paced("https://rpc.example.org/v2/notakey", {});
  expect(own).toStartWith("http://127.0.0.1:");
  expect(paced("https://rpc.example.org/v2/notakey", {})).toBe(own);
  expect(paced(own, { RPC_PACE: "20" })).toBe(own);
  expect(paced("http://127.0.0.1:8546", { RPC_PACE: "20" })).not.toBe("http://127.0.0.1:8546");
});
