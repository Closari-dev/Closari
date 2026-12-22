import { describe, expect, test } from "bun:test";
import { createAlerts, jsonLogger } from "@closari/service";
import {
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  ExecutionRevertedError,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  type Hex,
  HttpRequestError,
  parseAbi,
  TransactionNotFoundError,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ERROR_ABI, housePoolAbi } from "../../src/abis.ts";
import { Executor, HINT_RETRY_MS, HINT_TRIES } from "../../src/executor.ts";
import type { Action } from "../../src/planner.ts";
import { addr, CLOSE, D, day, snap, T1 } from "./fixtures.ts";

const POOL = addr(0xb001);
const MARKET = addr(0x1000);
const ACCOUNT = privateKeyToAccount(`0x${"11".repeat(32)}`);

function reverted(errorName: string) {
  const data = encodeErrorResult({ abi: ERROR_ABI, errorName, args: [] } as never);
  return new BaseError("call reverted", {
    cause: new ContractFunctionRevertedError({ abi: ERROR_ABI, data, functionName: "f" }),
  });
}

function processedLog(id: bigint, address: Address = POOL) {
  return {
    address,
    topics: encodeEventTopics({ abi: housePoolAbi, eventName: "WithdrawProcessed", args: { id } }),
    data: encodeAbiParameters([{ type: "uint256" }], [1_000n]),
  };
}

type Sim = Error | null | (() => Error | null);

/** An executor over fake clients: `sims` are the outcomes of successive simulations (an error throws; a function
 *  runs before, so it can move the fake proxy's state). `read` serves readContract (the proxy, for settleClose). */
function harness(
  receipt: { status: string; logs: unknown[] },
  sims: Sim[] = [],
  read: (p: { functionName: string; args?: readonly unknown[] }) => Promise<unknown> = async () => {
    throw new ExecutionRevertedError({ message: "proxy disabled" });
  },
  hintRetryMs = 0,
) {
  const alerts = createAlerts({ log: jsonLogger(() => {}), clock: () => 0 });
  let n = 0;
  let nonce = 0;
  const calls: Record<string, unknown>[] = [];
  const client = {
    readContract: read,
    simulateContract: async (p: Record<string, unknown>) => {
      calls.push(p);
      const s = sims[n++] ?? null;
      const r = typeof s === "function" ? s() : s;
      if (r) throw r;
      return { request: p };
    },
    estimateContractGas: async () => 100_000n,
    getBlock: async () => ({ baseFeePerGas: 1n, gasLimit: 2n ** 50n }),
    estimateMaxPriorityFeePerGas: async () => 0n,
    getTransactionCount: async () => nonce,
    getTransaction: async ({ hash }: { hash: Hex }) => {
      throw new TransactionNotFoundError({ hash });
    },
    sendRawTransaction: async () => {
      nonce++;
    },
    getTransactionReceipt: async () => ({ ...receipt, gasUsed: 90_000n }),
  };
  const ex = new Executor({
    clients: { client, account: ACCOUNT, chainId: 31337 } as never,
    contracts: { pool: POOL } as never,
    rounds: null,
    log: jsonLogger(() => {}),
    alerts,
    cfg: { txTimeoutSeconds: 30 } as never,
    hintRetryMs,
  });
  return { ex, alerts, client, simulations: () => n, calls };
}

const MASK = (1n << 64n) - 1n;
const rid = (phase: bigint, n: bigint) => (phase << 64n) | n;

/** A proxy over `phases` (phase → aggregator round → updatedAt) whose current phase is the highest key. */
function proxy(phases: Map<number, Record<number, number>>) {
  return async (p: { functionName: string; args?: readonly unknown[] }) => {
    const current = Math.max(...phases.keys());
    const row = (id: bigint) => {
      const at = phases.get(Number(id >> 64n))?.[Number(id & MASK)];
      return [id, 100n, BigInt(at ?? 0), BigInt(at ?? 0), id] as const;
    };
    if (p.functionName === "latestRoundData") {
      const n = Math.max(0, ...Object.keys(phases.get(current) ?? {}).map(Number));
      return row(rid(BigInt(current), BigInt(n)));
    }
    return row(p.args?.[0] as bigint);
  };
}

const queue: Action = { kind: "processQueue", maxItems: 50, due: 0 };
const sweep: Action = { kind: "sweep", market: MARKET, traded: false, due: 0 };

describe("executor", () => {
  test("processQueue counts the pool's WithdrawProcessed events (0 when the queue did not move)", async () => {
    const idle = harness({ status: "success", logs: [] });
    expect(await idle.ex.run(queue, snap())).toMatchObject({ status: "sent", processed: 0 });
    const moved = harness({
      status: "success",
      logs: [processedLog(0n), processedLog(1n), processedLog(2n, addr(0xdead))],
    });
    expect(await moved.ex.run(queue, snap())).toMatchObject({ status: "sent", processed: 2 });
    // Other actions carry no count.
    const other = harness({ status: "success", logs: [] });
    expect((await other.ex.run(sweep, snap())).processed).toBeUndefined();
  });

  test("a reverted receipt whose call now reverts with a benign error is skipped, with no alert", async () => {
    const h = harness({ status: "reverted", logs: [] }, [null, reverted("AlreadySwept")]);
    expect(await h.ex.run(sweep, snap())).toMatchObject({
      status: "skipped",
      errorName: "AlreadySwept",
      hash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
      gasUsed: 90_000n,
    });
    expect(h.simulations()).toBe(2);
    expect(h.alerts.sent).toEqual([]);
  });

  test("a reverted receipt is an alert when the call still passes or reverts with another error", async () => {
    const passes = harness({ status: "reverted", logs: [] });
    expect((await passes.ex.run(sweep, snap())).status).toBe("reverted");
    expect(passes.simulations()).toBe(2);
    expect(passes.alerts.sent.map((a) => a.key)).toEqual(["reverted:sweep"]);
    const other = harness({ status: "reverted", logs: [] }, [null, reverted("FeesFirst")]);
    expect((await other.ex.run(sweep, snap())).status).toBe("reverted");
    expect(other.alerts.sent.map((a) => a.key)).toEqual(["reverted:sweep"]);
  });

  test("settleClose with no findable round is skipped (noRound), not an alert", async () => {
    const h = harness({ status: "success", logs: [] });
    const d = day();
    const a: Action = { kind: "settleClose", token: d.token, dayId: d.dayId, due: 0 };
    expect(await h.ex.run(a, snap({ days: [d] }))).toMatchObject({
      status: "skipped",
      noRound: true,
    });
    expect(h.alerts.sent).toEqual([]);
  });

  test("a transport error while searching is a retry, never a missing round", async () => {
    const h = harness({ status: "success", logs: [] }, [], async () => {
      throw new HttpRequestError({ url: "https://rpc.invalid/v2/SECRETKEY", status: 429 });
    });
    const d = day();
    const a: Action = { kind: "settleClose", token: d.token, dayId: d.dayId, due: 0 };
    const res = await h.ex.run(a, snap({ days: [d] }));
    expect(res).toMatchObject({ status: "retry", errorName: "HttpRequestError" });
    expect(res.noRound).toBeUndefined();
    expect(res.error).not.toContain("SECRETKEY");
    expect(h.simulations()).toBe(0);
    expect(h.alerts.sent).toEqual([]);
  });

  test("the proxy moves between the search and the call: search again and send the new close round", async () => {
    const d = day();
    const a: Action = { kind: "settleClose", token: d.token, dayId: d.dayId, due: 0 };
    // A new round at or before the bell lands after the search (BadRound).
    const late = new Map([[1, { 1: CLOSE - 100, 2: CLOSE - 50 } as Record<number, number>]]);
    const h1 = harness(
      { status: "success", logs: [] },
      [
        () => {
          (late.get(1) as Record<number, number>)[3] = CLOSE - 10;
          return reverted("BadRound");
        },
      ],
      proxy(late),
    );
    expect(await h1.ex.run(a, snap({ days: [d] }))).toMatchObject({ status: "sent" });
    expect(h1.calls.map((c) => (c.args as unknown[])[2])).toEqual([rid(1n, 2n), rid(1n, 3n)]);
    expect(h1.alerts.sent).toEqual([]);
    // A phase switch after the bell to an aggregator whose rounds began before it (spec §16): the contract now
    // reads the new phase, so the old-phase hint reverts PhaseMismatch and the search moves to phase 2.
    const sw = new Map([[1, { 1: CLOSE - 100, 2: CLOSE - 50 } as Record<number, number>]]);
    const h2 = harness(
      { status: "success", logs: [] },
      [
        () => {
          sw.set(2, { 1: CLOSE - 200, 2: CLOSE - 20, 3: CLOSE + 30 });
          return reverted("PhaseMismatch");
        },
      ],
      proxy(sw),
    );
    expect(await h2.ex.run(a, snap({ days: [d] }))).toMatchObject({ status: "sent" });
    expect(h2.calls.map((c) => (c.args as unknown[])[2])).toEqual([rid(1n, 2n), rid(2n, 2n)]);
    // A mined settleClose that reverted, and now simulates BadRound: searched again too.
    const mined = new Map([[1, { 1: CLOSE - 100 } as Record<number, number>]]);
    let receipts = 0;
    const h3 = harness(
      { status: "success", logs: [] },
      [
        null,
        () => {
          (mined.get(1) as Record<number, number>)[2] = CLOSE - 5;
          return reverted("BadRound");
        },
      ],
      proxy(mined),
    );
    h3.client.getTransactionReceipt = async () => ({
      status: receipts++ === 0 ? "reverted" : "success",
      logs: [],
      gasUsed: 1n,
    });
    expect(await h3.ex.run(a, snap({ days: [d] }))).toMatchObject({ status: "sent" });
    expect(h3.calls.map((c) => (c.args as unknown[])[2])).toEqual([
      rid(1n, 1n),
      rid(1n, 1n),
      rid(1n, 2n),
    ]);
    expect(h3.alerts.sent).toEqual([]);
  });

  test("a hint the contract keeps refusing is an alert after HINT_TRIES searches", async () => {
    const d = day();
    const a: Action = { kind: "settleClose", token: d.token, dayId: d.dayId, due: 0 };
    const p = new Map([[1, { 1: CLOSE - 100 } as Record<number, number>]]);
    const h = harness(
      { status: "success", logs: [] },
      Array.from({ length: HINT_TRIES + 1 }, () => reverted("BadRound")),
      proxy(p),
    );
    expect(await h.ex.run(a, snap({ days: [d] }))).toMatchObject({
      status: "alert",
      errorName: "BadRound",
    });
    expect(h.simulations()).toBe(HINT_TRIES);
    expect(h.alerts.sent.map((x) => x.key)).toEqual([
      `action:settleClose:BadRound:${d.token}:${d.dayId}`,
    ]);
    // Other actions are not retried in place.
    const other = harness({ status: "success", logs: [] }, [reverted("BadRound"), null]);
    expect((await other.ex.run(sweep, snap())).status).toBe("alert");
    expect(other.simulations()).toBe(1);
  });

  test("each re-search waits HINT_RETRY_MS first (injectable); the default is about 2 s", async () => {
    expect(HINT_RETRY_MS).toBe(2_000);
    const d = day();
    const a: Action = { kind: "settleClose", token: d.token, dayId: d.dayId, due: 0 };
    const p = new Map([[1, { 1: CLOSE - 100 } as Record<number, number>]]);
    const h = harness(
      { status: "success", logs: [] },
      Array.from({ length: HINT_TRIES }, () => reverted("BadRound")),
      proxy(p),
      40,
    );
    const t0 = performance.now();
    expect((await h.ex.run(a, snap({ days: [d] }))).status).toBe("alert");
    // HINT_TRIES - 1 pauses: none before the earliest try, none after the last.
    expect(performance.now() - t0).toBeGreaterThanOrEqual(40 * (HINT_TRIES - 1) - 5);
  });
});

describe("listDay while the asset's feed cannot be read", () => {
  const a: Action = {
    kind: "listDay",
    token: addr(0xa1),
    dayId: 20784,
    forced: false,
    pending: [],
    due: 0,
  };
  const ok = { status: "success", logs: [] };
  const proxyReverts = () => new ExecutionRevertedError({ message: "proxy disabled" });
  /** The allow-list answers with the feed; `feed` is the proxy's own answer. */
  const reads = (feed: () => unknown) => async (p: { functionName: string }) => {
    if (p.functionName === "asset") return { clFeed: addr(0xfeed) };
    return feed();
  };
  const fails = (e: Error) => () => {
    throw e;
  };
  /** The listing as viem reports it: the proxy's own text comes through the factory. */
  const listing = () =>
    new BaseError("call reverted", {
      cause: new ContractFunctionRevertedError({
        abi: ERROR_ABI,
        data: encodeErrorResult({
          abi: parseAbi(["error Error(string)"]),
          errorName: "Error",
          args: ["proxy disabled"],
        }),
        functionName: "listDay",
      }),
    });

  test("waits and tries again: no alert for each try", async () => {
    const h = harness(ok, [listing()], reads(fails(proxyReverts())));
    expect(await h.ex.run(a, snap())).toMatchObject({
      status: "retry",
      errorName: "FeedUnreadable",
    });
    expect(h.alerts.sent).toEqual([]);
  });

  test("an unknown revert stays an alert when the feed answers, or when the node does not", async () => {
    const answers = reads(() => [1n, 1n, 0n, 1n, 1n]);
    const down = reads(fails(new HttpRequestError({ url: "http://rpc.invalid", body: {} })));
    for (const read of [answers, down]) {
      const h = harness(ok, [listing()], read);
      expect((await h.ex.run(a, snap())).status).toBe("alert");
      expect(h.alerts.sent.map((x) => x.key)).toEqual([`action:listDay:Error:${T1}:${D + 2}`]);
    }
  });

  test("the contracts' own errors keep their class, whatever the feed does", async () => {
    const cases: [string, string][] = [
      ["BadReferencePrice", "alert"],
      ["SweepsPending", "retry"],
      ["TooLate", "retry"],
    ];
    for (const [name, status] of cases) {
      const h = harness(ok, [reverted(name)], reads(fails(proxyReverts())));
      expect(await h.ex.run(a, snap())).toMatchObject({ status, errorName: name });
    }
  });

  test("only a listing asks the feed", async () => {
    let asked = 0;
    const h = harness(ok, [listing()], async () => {
      asked++;
      throw proxyReverts();
    });
    expect((await h.ex.run(sweep, snap())).status).toBe("alert");
    expect(asked).toBe(0);
  });
});
