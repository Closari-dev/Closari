import { describe, expect, test } from "bun:test";
import {
  BaseError,
  BlockNotFoundError,
  ContractFunctionRevertedError,
  createPublicClient,
  encodeErrorResult,
  HttpRequestError,
  http,
  InsufficientFundsError,
  RpcRequestError,
  TransactionExecutionError,
  WaitForTransactionReceiptTimeoutError,
} from "viem";
import { ERROR_ABI, settlementOracleAbi, withErrors } from "../../src/abis.ts";
import { classify, revertName, safeErrorText, tickHealth } from "../../src/errors.ts";
import { addr, D, ROUND, T1 } from "./fixtures.ts";

function reverted(errorName: string, args: readonly unknown[] = []) {
  const data = encodeErrorResult({ abi: ERROR_ABI, errorName, args } as never);
  return new BaseError("call reverted", {
    cause: new ContractFunctionRevertedError({ abi: ERROR_ABI, data, functionName: "f" }),
  });
}

type RpcReply = { code: number; message: string; data?: string };
const data = (errorName: string) =>
  encodeErrorResult({ abi: ERROR_ABI, errorName, args: [] } as never);

/** What a simulated settleClose throws when the node answers its eth_call with this error, or (null) answers another
 *  request of the batch twice, so that this one has no reply. It runs viem's own batching transport and error mapping;
 *  only fetch is replaced. */
async function nodeAnswers(reply: RpcReply | null): Promise<unknown> {
  const client = createPublicClient({
    transport: http("https://rpc.invalid/v2/SECRETKEY", {
      batch: true,
      retryCount: 0,
      fetchFn: (async (_url: unknown, init?: { body?: unknown }) => {
        const calls = JSON.parse(String(init?.body)) as { id: number; method: string }[];
        const other = { jsonrpc: "2.0", id: calls[0]?.id, result: "0x7a69" }; // eth_chainId
        return Response.json(
          calls.map(({ id, method }) =>
            method === "eth_call" && reply ? { jsonrpc: "2.0", id, error: reply } : other,
          ),
        );
      }) as unknown as typeof fetch,
    }),
  });
  const [, call] = await Promise.allSettled([
    client.getChainId(),
    client.simulateContract({
      address: addr(0xb004),
      abi: withErrors(settlementOracleAbi),
      functionName: "settleClose",
      args: [T1, D, ROUND],
    } as never),
  ]);
  if (call.status !== "rejected") throw new Error("the call did not fail");
  return call.reason;
}

describe("error decoding and classes", () => {
  test("ERROR_ABI holds the errors of every contract the keeper calls, once each", () => {
    const names = ERROR_ABI.map((e) => ("name" in e ? e.name : ""));
    for (const n of [
      "AlreadyFinal",
      "AlreadyListed",
      "FeesFirst",
      "ClGasTooLow",
      "QueuePending",
      "NoMarketsOpened",
      "NotTrading",
      "MarketsTrading",
    ]) {
      expect(names).toContain(n);
    }
    const sigs = ERROR_ABI.map((e) => JSON.stringify(e));
    expect(new Set(sigs).size).toBe(sigs.length);
  });

  test("withErrors adds missing errors without duplicating", () => {
    const abi = withErrors([{ type: "error", name: "AlreadyFinal", inputs: [] }]);
    expect(abi.filter((e) => "name" in e && e.name === "AlreadyFinal").length).toBe(1);
  });

  test("benign, retry and alert", () => {
    expect(classify(reverted("AlreadyFinal"))).toMatchObject({
      cls: "benign",
      name: "AlreadyFinal",
    });
    expect(
      classify(reverted("AlreadyListed", ["0x0000000000000000000000000000000000000001", 7])),
    ).toMatchObject({ cls: "benign" });
    expect(classify(reverted("FeesFirst"))).toMatchObject({ cls: "retry", name: "FeesFirst" });
    expect(
      classify(reverted("NoMarketsOpened", ["0x0000000000000000000000000000000000000001", 7])).cls,
    ).toBe("retry");
    expect(classify(reverted("BadRound"))).toMatchObject({ cls: "alert", name: "BadRound" });
    expect(
      classify(new HttpRequestError({ url: "http://x", body: {}, details: "ECONNREFUSED" })).cls,
    ).toBe("retry");
    expect(classify(reverted("PhaseMismatch"))).toMatchObject({
      cls: "alert",
      name: "PhaseMismatch",
    });
    expect(classify(reverted("TooEarly")).cls).toBe("benign");
    expect(classify(reverted("ReferenceStale", [7n]))).toMatchObject({
      cls: "retry",
      name: "ReferenceStale",
    });
    expect(classify(new Error("weird")).cls).toBe("alert");
  });

  test("a listing the pool has no room for yet retries", () => {
    for (const name of ["SweepsPending", "ReserveCapExceeded", "QueueFirst", "QueuePending"])
      expect(classify(reverted(name))).toMatchObject({ cls: "retry", name });
    // Clears only when the timelock changes a budget or a limit.
    expect(classify(reverted("BudgetTooLarge"))).toMatchObject({ cls: "alert" });
  });

  test("a listing at the cutoff edge or behind a late close retries", () => {
    expect(classify(reverted("TooLate", [7]))).toMatchObject({ cls: "retry", name: "TooLate" });
    expect(classify(reverted("TooLate"))).toMatchObject({ cls: "retry", name: "TooLate" });
    expect(
      classify(reverted("PreviousDayNotFinal", ["0x0000000000000000000000000000000000000001", 7])),
    ).toMatchObject({ cls: "retry", name: "PreviousDayNotFinal" });
  });

  test("a revert with no decodable name is an alert, not a network retry", async () => {
    const bare = await nodeAnswers({ code: 3, message: "" });
    expect(revertName(bare)).toBeUndefined();
    expect(classify(bare)).toMatchObject({ cls: "alert", name: "UnknownRevert" });
    for (const reply of [
      { code: 3, message: "execution reverted" },
      { code: 3, message: "execution reverted", data: "0x" },
      { code: -32603, message: "execution reverted" },
      { code: -32000, message: "execution reverted" },
    ])
      expect(classify(await nodeAnswers(reply)).cls).toBe("alert");
    // Revert data with a selector no Closari contract has: the selector is the name.
    expect(
      classify(await nodeAnswers({ code: 3, message: "execution reverted", data: "0xdeadbeef" })),
    ).toMatchObject({ cls: "alert", name: "0xdeadbeef" });
  });

  test.each([
    [-32603, "Internal error"],
    [-32603, "header not found"],
    [-32603, "sequencer unavailable"],
    [-32603, "out of gas"],
    [-32000, "header not found"],
    [-32005, "rate limit exceeded"],
  ])("a node failure (%i %s) is a retry, though viem calls it a revert", async (code, message) => {
    const k = classify(await nodeAnswers({ code, message }));
    // The class is named, not the node's text.
    expect(k).toMatchObject({ cls: "retry", name: "RpcRequestError" });
  });

  test("a reply missing from the batch is a retry", async () => {
    const e = await nodeAnswers(null);
    // viem fills the gap with a -32603 of its own and wraps it as a revert.
    expect((e as BaseError).walk((x) => x instanceof ContractFunctionRevertedError)).not.toBeNull();
    expect(classify(e)).toMatchObject({ cls: "retry", name: "RpcRequestError" });
  });

  test("a receipt that did not come in time, or a block the node does not have, is a retry", () => {
    expect(
      classify(new WaitForTransactionReceiptTimeoutError({ hash: `0x${"11".repeat(32)}` })),
    ).toMatchObject({ cls: "retry", name: "WaitForTransactionReceiptTimeoutError" });
    // Estimating fees reads the latest block; a node that answers null for it is behind.
    expect(
      classify(new BaseError("estimate failed", { cause: new BlockNotFoundError({}) })),
    ).toMatchObject({ cls: "retry", name: "BlockNotFoundError" });
  });

  test("the contract's own errors keep their class, whatever code the node files them under", async () => {
    for (const code of [3, -32000, -32603]) {
      const answer = (name: string) =>
        nodeAnswers({ code, message: "execution reverted", data: data(name) });
      expect(classify(await answer("BadRound"))).toMatchObject({ cls: "alert", name: "BadRound" });
      expect(classify(await answer("PhaseMismatch"))).toMatchObject({
        cls: "alert",
        name: "PhaseMismatch",
      });
      expect(classify(await answer("AlreadyFinal")).cls).toBe("benign");
      expect(classify(await answer("FeesFirst")).cls).toBe("retry");
    }
    expect(
      classify(
        await nodeAnswers({ code: -32603, message: "insufficient funds for gas * price + value" }),
      ),
    ).toMatchObject({ cls: "alert", name: "InsufficientFunds" });
  });

  test("insufficient funds is an alert even when an RPC error is in the chain", () => {
    const rpc = new RpcRequestError({
      body: {},
      error: { code: -32000, message: "insufficient funds for gas * price + value" },
      url: "http://rpc.invalid",
    });
    const err = new TransactionExecutionError(new InsufficientFundsError({ cause: rpc }), {
      account: { address: "0x0000000000000000000000000000000000000001", type: "json-rpc" },
    } as never);
    expect(classify(err)).toMatchObject({ cls: "alert", name: "InsufficientFunds" });
    // Matched by text too, when the node's message is not mapped to InsufficientFundsError.
    expect(
      classify(
        new BaseError("send failed", {
          cause: new RpcRequestError({
            body: {},
            error: { code: -32003, message: "insufficient funds for transfer" },
            url: "http://rpc.invalid",
          }),
        }),
      ),
    ).toMatchObject({ cls: "alert", name: "InsufficientFunds" });
  });

  test("safeErrorText never carries the URL of a viem error or the message of another error", () => {
    const http = new HttpRequestError({
      url: "https://rpc.invalid/v2/SECRETKEY",
      body: {},
      details: "ECONNREFUSED",
    });
    expect(String(http)).toContain("SECRETKEY");
    expect(safeErrorText(http)).not.toContain("SECRETKEY");
    expect(safeErrorText(http)).toBe(http.shortMessage);
    expect(safeErrorText(new TypeError("fetch https://hook.invalid/T0/SECRET failed"))).toBe(
      "TypeError",
    );
    expect(safeErrorText("boom")).toBe("unknown error");
  });

  test("classify's message is safe text: no URL from any error", () => {
    const http = new HttpRequestError({ url: "https://rpc.invalid/v2/SECRETKEY", body: {} });
    const wrapped = new BaseError("read failed", { cause: http });
    for (const e of [http, wrapped, new Error("https://rpc.invalid/v2/SECRETKEY"), "boom"])
      expect(classify(e).message).not.toContain("SECRETKEY");
    expect(classify(wrapped)).toMatchObject({ cls: "retry", name: "HttpRequestError" });
  });

  test("tickHealth counts consecutive failures and alerts from the third", () => {
    let h = tickHealth(0, false);
    expect(h).toEqual({ failures: 1, alert: false });
    h = tickHealth(h.failures, false);
    expect(h).toEqual({ failures: 2, alert: false });
    h = tickHealth(h.failures, false);
    expect(h).toEqual({ failures: 3, alert: true });
    expect(tickHealth(h.failures, false)).toEqual({ failures: 4, alert: true });
    expect(tickHealth(h.failures, true)).toEqual({ failures: 0, alert: false });
    expect(tickHealth(0, true)).toEqual({ failures: 0, alert: false });
  });

  test("revertName reads a decoded error", () => {
    expect(revertName(reverted("QueuePending"))).toBe("QueuePending");
    expect(revertName(new Error("x"))).toBeUndefined();
  });
});
