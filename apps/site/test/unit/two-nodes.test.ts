// A transaction that has just been sent, read through the two public nodes of Base as they answered on 2026-12-26:
// base-rpc.publicnode.com refuses a hash that it does not know yet with HTTP 403 and code -32602, mainnet.base.org says null, and
// a node that has had enough calls says so. None of that may look like a failed transaction: whoever reads "failed" sends again.
import { afterEach, describe, expect, test } from "bun:test";
import type { Hex } from "viem";
import { createReader } from "../../src/live/chain/client.ts";
import type { LiveConfig } from "../../src/live/config.ts";
import { SENT_TEXT, TxError, type TxStep, waitForHash } from "../../src/live/tx/send.ts";

const HASH: Hex = `0x${"ab".repeat(32)}`;
const TO = `0x${"11".repeat(20)}`;
const FROM = `0x${"22".repeat(20)}`;
const BLOCK_HASH = `0x${"cd".repeat(32)}`;
const receipt = {
  transactionHash: HASH,
  transactionIndex: "0x0",
  blockHash: BLOCK_HASH,
  blockNumber: "0x64",
  from: FROM,
  to: TO,
  cumulativeGasUsed: "0x5208",
  gasUsed: "0x5208",
  effectiveGasPrice: "0x1",
  contractAddress: null,
  logs: [],
  logsBloom: `0x${"00".repeat(256)}`,
  status: "0x1",
  type: "0x2",
};
const transaction = {
  hash: HASH,
  blockHash: BLOCK_HASH,
  blockNumber: "0x64",
  transactionIndex: "0x0",
  from: FROM,
  to: TO,
  nonce: "0x1",
  value: "0x0",
  gas: "0x5208",
  gasPrice: "0x1",
  input: "0x",
  type: "0x0",
  v: "0x1b",
  r: "0x1",
  s: "0x1",
};

type Call = { id: number; method: string };
type Mode = "refuses" | "null" | "limited" | "knows";
const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
});

/** A node; `mode` says how it answers a question about the hash, and "limited" how it answers everything. */
function node(mode: () => Mode) {
  const asked: string[] = [];
  let block = 100;
  const error = (id: number, code: number, message: string) => ({
    jsonrpc: "2.0",
    id,
    error: { code, message },
  });
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body = (await req.json()) as Call | Call[];
      const calls = Array.isArray(body) ? body : [body];
      asked.push(...calls.map((c) => c.method));
      const byHash = (c: Call) =>
        c.method === "eth_getTransactionReceipt" || c.method === "eth_getTransactionByHash";
      const m = mode();
      const refused = calls.find(byHash);
      if (m === "refuses" && refused)
        return Response.json(
          error(
            refused.id,
            -32602,
            "Archive requests require a personal token. Get one at: https://www.allnodes.com/publicnode",
          ),
          { status: 403 },
        );
      const answer = (c: Call) => {
        if (m === "limited") return error(c.id, -32007, "25/second request limit reached");
        const result = byHash(c)
          ? m !== "knows"
            ? null
            : c.method === "eth_getTransactionReceipt"
              ? receipt
              : transaction
          : c.method === "eth_blockNumber"
            ? `0x${(++block).toString(16)}`
            : "0x2105";
        return { jsonrpc: "2.0", id: c.id, result };
      };
      return Response.json(Array.isArray(body) ? calls.map(answer) : answer(body));
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}`, asked };
}

const reader = (first: string, second: string | null) =>
  createReader({
    mode: "live",
    apiUrl: "http://127.0.0.1:1",
    chainId: 8453,
    rpcUrl: first,
    fallbackRpcUrl: second,
    factory: TO,
    explorerUrl: "https://basescan.org",
    faucetUrl: null,
    builder: FROM,
    walletConnectProjectId: null,
  } as LiveConfig);

async function wait(first: string, second: string | null, forMs = 20_000) {
  const steps: TxStep[] = [];
  const result = await waitForHash(
    { reader: reader(first, second) },
    HASH,
    "Buy shares",
    (s) => steps.push({ ...s }),
    { wait: { forMs, pauseMs: 200 } },
  ).catch((e) => e);
  return { result, seen: steps.map((s) => s.status), steps };
}

describe("a transaction that both nodes do not know yet", () => {
  test("the first refuses it, the second says null, then it is mined: sent, then confirmed", async () => {
    const start = Date.now();
    const known = () => Date.now() - start > 2_500;
    const first = node(() => (known() ? "knows" : "refuses"));
    const second = node(() => (known() ? "knows" : "null"));
    const { seen, steps } = await wait(first.url, second.url);
    expect(seen).toEqual(["sent", "confirmed"]);
    expect(steps[1]?.block).toBe(100);
  }, 30_000);

  test("the first refuses for good and only the second ever knows it: confirmed", async () => {
    const start = Date.now();
    const first = node(() => "refuses");
    const second = node(() => (Date.now() - start > 1_500 ? "knows" : "null"));
    expect((await wait(first.url, second.url)).seen).toEqual(["sent", "confirmed"]);
  }, 30_000);

  test("the second node, which answers null, is asked first about a hash; the first keeps the state", async () => {
    const first = node(() => "knows");
    const second = node(() => "knows");
    const r = reader(first.url, second.url);
    await r.getTransactionReceipt({ hash: HASH });
    await r.getBlockNumber();
    expect(second.asked).toEqual(["eth_getTransactionReceipt"]);
    expect(first.asked).toEqual(["eth_blockNumber"]);
  });
});

describe("nodes that refuse for a while", () => {
  test("both are at their limit for longer than the retries last, then the transaction is there: confirmed", async () => {
    const start = Date.now();
    const mode = () => (Date.now() - start > 17_000 ? "knows" : "limited");
    const { seen } = await wait(node(mode).url, node(mode).url, 60_000);
    expect(seen).toEqual(["sent", "confirmed"]);
  }, 70_000);

  test("one refuses the hash and the other is at its limit until the wait is over: sent, never failed", async () => {
    const { result, seen, steps } = await wait(
      node(() => "refuses").url,
      node(() => "limited").url,
      4_000,
    );
    expect(seen).toEqual(["sent", "unknown"]);
    expect(steps[1]).toMatchObject({ hash: HASH, error: SENT_TEXT });
    expect(SENT_TEXT).toStartWith("Sent, waiting for confirmation.");
    // The hash on the error is what keeps the page from offering the same order again (afterError in desk.ts).
    expect(result).toBeInstanceOf(TxError);
    expect((result as TxError).hash).toBe(HASH);
  }, 30_000);

  test("a build with one node, the refusing one: sent, never failed", async () => {
    const { seen } = await wait(node(() => "refuses").url, null, 3_000);
    expect(seen).toEqual(["sent", "unknown"]);
  }, 30_000);
});
