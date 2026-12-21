import { describe, expect, test } from "bun:test";
import {
  BaseError,
  ContractFunctionRevertedError,
  encodeErrorResult,
  HttpRequestError,
  InsufficientFundsError,
  RpcRequestError,
  TransactionExecutionError,
} from "viem";
import { ERROR_ABI, withErrors } from "../../src/abis.ts";
import { classify, revertName, safeErrorText, tickHealth } from "../../src/errors.ts";

function reverted(errorName: string, args: readonly unknown[] = []) {
  const data = encodeErrorResult({ abi: ERROR_ABI, errorName, args } as never);
  return new BaseError("call reverted", {
    cause: new ContractFunctionRevertedError({ abi: ERROR_ABI, data, functionName: "f" }),
  });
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

  test("a listing at the cutoff edge or behind a late close retries", () => {
    expect(classify(reverted("TooLate", [7]))).toMatchObject({ cls: "retry", name: "TooLate" });
    expect(classify(reverted("TooLate"))).toMatchObject({ cls: "retry", name: "TooLate" });
    expect(
      classify(reverted("PreviousDayNotFinal", ["0x0000000000000000000000000000000000000001", 7])),
    ).toMatchObject({ cls: "retry", name: "PreviousDayNotFinal" });
  });

  test("a revert with no decodable data is an alert, not a network retry", () => {
    const rpc = new RpcRequestError({
      body: {},
      error: { code: 3, message: "" },
      url: "http://rpc.invalid",
    });
    const err = new BaseError("call reverted", {
      cause: new ContractFunctionRevertedError({
        abi: ERROR_ABI,
        functionName: "f",
        message: "",
        cause: rpc,
      }),
    });
    expect(revertName(err)).toBeUndefined();
    expect(classify(err)).toMatchObject({ cls: "alert", name: "UnknownRevert" });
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
