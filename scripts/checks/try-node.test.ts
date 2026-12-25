// The probe that enter-secrets.sh runs before it saves the address of the registered node, against a made-up provider.
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { chain } from "@closari/core";
import { NEEDS, tryNode } from "../../infra/shared-host/production/try-node.ts";

const CHANGED = 74_313_269;
const HEAD = 75_000_000;
const NOW = 1_798_200_000;
const NVDA = chain.LAUNCH_STOCKS[0]?.token.toLowerCase();
type Call = { id: number; method: string; params: unknown[] };
type Provider = {
  chainId: number;
  /** The most blocks and addresses for logs, null: it serves none. */
  logs: { blocks: number; addresses: number } | null;
  /** Answers for logs without an error, and with nothing. */
  silent: boolean;
  oldState: boolean;
  /** What it says for a transaction that it does not know. */
  unknown: "null" | "refusal" | "nothing";
  batch: number;
  age: number;
};
const good: Provider = {
  chainId: 8453,
  logs: { blocks: 10_000, addresses: 10 },
  silent: false,
  oldState: true,
  unknown: "null",
  batch: 100,
  age: 1,
};

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => server?.stop(true));

function provider(p: Provider, path = "/v2/s3cretKey"): string {
  const answer = ({ id, method, params }: Call) => {
    const no = (message: string) => ({ jsonrpc: "2.0", id, error: { code: -32600, message } });
    const yes = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    if (method === "eth_chainId") return yes(`0x${p.chainId.toString(16)}`);
    if (method === "eth_getBlockByNumber")
      return yes({
        number: `0x${HEAD.toString(16)}`,
        timestamp: `0x${(NOW - p.age).toString(16)}`,
      });
    if (method === "eth_getLogs") {
      const f = params[0] as { address: string[]; fromBlock: string; toBlock: string };
      const [from, to] = [Number(f.fromBlock), Number(f.toBlock)];
      if (!p.logs || to - from + 1 > p.logs.blocks || f.address.length > p.logs.addresses)
        return no("your plan allows fewer blocks: https://provider.test/v2/s3cretKey");
      const hit = !p.silent && from <= CHANGED && to >= CHANGED;
      return yes(hit ? [{ address: NVDA, blockNumber: `0x${CHANGED.toString(16)}` }] : []);
    }
    if (method.startsWith("eth_getTransaction")) {
      if (!/^0x[0-9a-f]{64}$/.test(params[0] as string)) return no("no hash");
      if (p.unknown === "refusal") return no("Archive requests require a personal token");
      return p.unknown === "null" ? yes(null) : { jsonrpc: "2.0", id };
    }
    const at = params[1] as string;
    if (at !== "latest" && !p.oldState) return no("missing trie node");
    return yes(`0x${(at !== "latest" && Number(at) < CHANGED ? 1000n : 1001n).toString(16)}`);
  };
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body = (await req.json()) as Call | Call[];
      if (!Array.isArray(body)) return Response.json(answer(body));
      if (body.length > p.batch) return new Response("too many", { status: 429 });
      return Response.json(body.map(answer));
    },
  });
  return `http://127.0.0.1:${server.port}${path}`;
}
const lacks = async (p: Partial<Provider>) =>
  (await tryNode(provider({ ...good, ...p }), { now: NOW }))
    .filter((r) => !r.ok)
    .map((r) => r.what);

test("a node that does all of it passes, and each thing that it lacks is named", async () => {
  expect(NEEDS).toEqual({ blocks: 10_000, addresses: 10, batch: 100 });
  expect(await lacks({})).toEqual([]);
  expect(await lacks({ chainId: 4663 })).toEqual(["it is a node of Base (chain 8453)"]);
  expect(await lacks({ chainId: 84_532 })).toEqual(["it is a node of Base (chain 8453)"]);
  expect(await lacks({ age: 600 })).toEqual(["its newest block is less than two minutes old"]);
  const logs = ["it gives the event logs of 10000 blocks and 10 addresses in one request"];
  expect(await lacks({ logs: null })).toEqual(logs);
  expect(await lacks({ logs: { blocks: 10, addresses: 10 } })).toEqual(logs);
  expect(await lacks({ logs: { blocks: 10_000, addresses: 5 } })).toEqual(logs);
  // One that answers "nothing happened" where something did.
  expect(await lacks({ silent: true })).toEqual(logs);
  expect(await lacks({ oldState: false })).toEqual(["it keeps old state (an archive node)"]);
  for (const unknown of ["refusal", "nothing"] as const)
    expect(await lacks({ unknown })).toEqual([
      "it says null for a transaction that nobody has sent",
    ]);
  expect(await lacks({ batch: 50 })).toEqual(["it answers 100 calls in one request"]);
});

test("the program takes the address on stdin, repeats it nowhere, and ends with an error when something is missing", async () => {
  const run = async (p: Partial<Provider>) => {
    // The clock is the real one here, so the block has to be new.
    const now = Math.floor(Date.now() / 1_000);
    const url = provider({ ...good, age: NOW - now, ...p });
    const child = Bun.spawn(["bun", "run", "infra/shared-host/production/try-node.ts"], {
      cwd: join(import.meta.dir, "..", ".."),
      stdin: new Blob([`${url}\n`]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const text =
      (await new Response(child.stdout).text()) + (await new Response(child.stderr).text());
    return { code: await child.exited, text };
  };
  const fine = await run({});
  expect(fine.code).toBe(0);
  expect(fine.text.match(/^ {2}ok {7}/gm)?.length).toBe(6);
  const poor = await run({ logs: { blocks: 10, addresses: 10 } });
  expect(poor.code).toBe(1);
  expect(poor.text).toContain("MISSING  it gives the event logs");
  for (const r of [fine, poor]) expect(r.text).not.toMatch(/s3cretKey|127\.0\.0\.1|provider\.test/);
}, 60_000);
