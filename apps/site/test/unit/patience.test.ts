// A node that puts a call off (its limits, a block that it does not have yet, a break on the way) is asked again by an action;
// an answer, a revert above all, is taken as it is.
import { afterEach, describe, expect, test } from "bun:test";
import { housePoolAbi } from "@closari/core";
import { ApiError } from "../../src/live/api/client.ts";
import { createPatientReader, createReader } from "../../src/live/chain/client.ts";
import { askAgain, isApiPutOff, isPutOff } from "../../src/live/chain/patience.ts";
import type { LiveConfig } from "../../src/live/config.ts";
import {
  CONTRACTS_ERROR,
  CONTRACTS_LOADING,
  flowErrorText,
  NOT_CONNECTED,
  notReadyText,
} from "../../src/live/desk.ts";
import { NO_ANSWER_TEXT, toTxError } from "../../src/live/tx/send.ts";

const POOL = `0x${"11".repeat(20)}` as const;
const ONE = `0x${"1".padStart(64, "0")}`;
type Say = { status?: number; code?: number; message?: string; result?: string };
const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
});

/** A node that gives `say(n)` for its n-th request. */
function node(say: (n: number) => Say) {
  const seen: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body = (await req.json()) as { id: number; method: string }[];
      seen.push(...body.map((c) => c.method));
      const s = say(seen.length);
      if (s.status) return new Response("", { status: s.status });
      return Response.json(
        body.map(({ id }) => ({
          jsonrpc: "2.0",
          id,
          ...(s.result ? { result: s.result } : { error: { code: s.code, message: s.message } }),
        })),
      );
    },
  });
  servers.push(server);
  const cfg = {
    chainId: 8453,
    rpcUrl: `http://127.0.0.1:${server.port}`,
    fallbackRpcUrl: null,
  } as LiveConfig;
  return { cfg, seen };
}
const supply = { address: POOL, abi: housePoolAbi, functionName: "totalSupply" } as const;
const QUICK = { forMs: 20_000, pausesMs: [10] };

describe("the reader of the actions", () => {
  const off: Record<string, Say> = {
    "HTTP 429": { status: 429 },
    "HTTP 503": { status: 503 },
    "a limit in the answer": { code: -32007, message: "25/second request limit reached" },
    "a block that it does not have yet": { code: -32000, message: "header not found" },
  };
  for (const [name, say] of Object.entries(off))
    test(`${name}, then the answer: the wait is told, and the call succeeds`, async () => {
      // The plain reader gives up after four tries.
      const n = node((i) => (i <= 5 ? say : { result: ONE }));
      const waits: boolean[] = [];
      const patient = createPatientReader(n.cfg, (w) => waits.push(w), QUICK);
      expect(await patient.readContract(supply)).toBe(1n);
      expect(n.seen).toHaveLength(6);
      expect(waits).toEqual([true, false]);
    }, 20_000);

  test("the plain reader fails then, and the text says that the network gave no answer", async () => {
    const e = await createReader(node(() => ({ status: 429 })).cfg)
      .readContract(supply)
      .catch((x) => x);
    expect(isPutOff(e)).toBe(true);
    expect(flowErrorText(e)).toBe(NO_ANSWER_TEXT);
    expect(toTxError(e, "prepare").message).toBe(NO_ANSWER_TEXT);
  }, 20_000);

  test("a revert is an answer: asked once, and no wait", async () => {
    for (const say of [
      { code: 3, message: "execution reverted" },
      { code: -32000, message: "execution reverted: header not found" },
    ]) {
      const n = node(() => say);
      const waits: boolean[] = [];
      const patient = createPatientReader(n.cfg, (w) => waits.push(w), QUICK);
      const e = await patient.readContract(supply).catch((x) => x);
      expect(isPutOff(e)).toBe(false);
      expect(n.seen).toHaveLength(1);
      expect(waits).toEqual([]);
    }
  });

  test("a question about a transaction is not repeated here", async () => {
    const n = node(() => ({ code: -32000, message: "header not found" }));
    const patient = createPatientReader(n.cfg, () => {}, QUICK);
    await patient.getTransactionReceipt({ hash: `0x${"ab".repeat(32)}` }).catch(() => {});
    expect(n.seen).toEqual(["eth_getTransactionReceipt"]);
  });

  test("an outage ends the patience, with the node's error", async () => {
    const waits: boolean[] = [];
    const patience = { forMs: 60, pausesMs: [20] };
    const o = { isLater: () => true, onWait: (w: boolean) => void waits.push(w), patience };
    await expect(askAgain(() => Promise.reject(new Error("off")), o)).rejects.toThrow("off");
    expect(waits).toEqual([true, false]);
  });
});

test("the API: put off is not refused", () => {
  const is = (code: ApiError["code"]) => isApiPutOff(new ApiError(code, 0, ""));
  for (const x of ["RATE_LIMITED", "NETWORK", "TIMEOUT"] as const) expect(is(x)).toBe(true);
  for (const x of ["GEO_BLOCKED", "RELAY_DISABLED", "MARKET_HALTED"] as const)
    expect(is(x)).toBe(false);
});

test("a connected wallet on the right network is never told to connect", () => {
  const at = { onRightChain: true, contracts: null, contractsError: false };
  expect(notReadyText(at)).toBe(CONTRACTS_LOADING);
  expect(notReadyText({ ...at, contractsError: true })).toBe(CONTRACTS_ERROR);
  expect(notReadyText({ ...at, onRightChain: false })).toBe(NOT_CONNECTED);
});
