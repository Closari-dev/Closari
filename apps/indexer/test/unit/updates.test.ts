import { describe, expect, test } from "bun:test";
import { settlementOracleAbi } from "@closari/core";
import {
  BaseError,
  encodeFunctionData,
  HttpRequestError,
  MethodNotFoundRpcError,
  MethodNotSupportedRpcError,
  type PublicClient,
  TimeoutError,
  TransactionNotFoundError,
} from "viem";
import { fetchSubmissionUpdate } from "../../src/proofs/updates.ts";
import { chainReader, isTraceUnsupported } from "../../src/reader.ts";
import {
  A,
  CONTRACTS as C,
  SCENARIO as S,
  scenarioMock,
  stubReader,
  txOf,
} from "../support/index.ts";

const call = (price8: bigint) =>
  encodeFunctionData({
    abi: settlementOracleAbi,
    functionName: "recordOpen",
    args: [S.token, S.day, 3, [scenarioMock(price8, S.open, S.open - 1)]],
  });
const want = { tx: txOf(19), token: S.token, dayId: S.day, kind: 1 as const, tier: 3 };
const fwd = A(0xff01);

describe("update bytes from a call trace", () => {
  const traceOf = (calls: object[]) => ({
    from: S.keeper,
    to: fwd,
    input: "0x12345678" as const,
    calls: calls as never,
  });
  test("a reverted attempt with the same tier and other bytes is skipped for the successful one", async () => {
    const r = stubReader();
    r.state.txs.set(txOf(19), { from: S.keeper, to: fwd, input: "0x12345678", value: 1n });
    r.state.traces.set(
      txOf(19),
      traceOf([
        { from: fwd, to: C.oracle, input: call(1n), error: "execution reverted" },
        { from: fwd, to: C.oracle, input: call(S.openPrice8) },
      ]),
    );
    const f = await fetchSubmissionUpdate(r, C.oracle, want);
    expect([f.source, f.updateData?.[0]]).toEqual([
      "trace",
      scenarioMock(S.openPrice8, S.open, S.open - 1),
    ]);
  });
  test("a successful call under a reverted frame did not happen", async () => {
    const r = stubReader();
    r.state.txs.set(txOf(19), { from: S.keeper, to: fwd, input: "0x12345678", value: 1n });
    r.state.traces.set(
      txOf(19),
      traceOf([
        {
          from: fwd,
          to: fwd,
          input: "0x01",
          error: "out of gas",
          calls: [{ from: fwd, to: C.oracle, input: call(S.openPrice8) }],
        },
      ]),
    );
    expect((await fetchSubmissionUpdate(r, C.oracle, want)).source).toBe("unavailable");
  });
  test("a transaction the RPC does not have is unavailable; other errors are thrown", async () => {
    const r = stubReader();
    r.tx = async () => {
      throw new TransactionNotFoundError({ hash: txOf(19) });
    };
    expect((await fetchSubmissionUpdate(r, C.oracle, want)).source).toBe("unavailable");
    r.tx = async () => {
      throw new Error("rpc timeout");
    };
    await expect(fetchSubmissionUpdate(r, C.oracle, want)).rejects.toThrow("timeout");
  });
});

describe("debug_traceTransaction errors", () => {
  const body = {};
  const url = "http://rpc.invalid";
  test("method not found or supported, a closed namespace, an old state: no trace", () => {
    expect(isTraceUnsupported(new MethodNotFoundRpcError(new Error("x")))).toBe(true);
    expect(isTraceUnsupported(new MethodNotSupportedRpcError(new Error("x")))).toBe(true);
    expect(isTraceUnsupported(new HttpRequestError({ body, url, status: 405 }))).toBe(true);
    expect(
      isTraceUnsupported(
        new BaseError("the method debug_traceTransaction does not exist/is not available"),
      ),
    ).toBe(true);
    expect(isTraceUnsupported(new BaseError("historical state not available"))).toBe(true);
  });
  test("a timeout, a 429 and a 5xx are transient", () => {
    expect(isTraceUnsupported(new TimeoutError({ body, url }))).toBe(false);
    expect(isTraceUnsupported(new HttpRequestError({ body, url, status: 429 }))).toBe(false);
    expect(isTraceUnsupported(new HttpRequestError({ body, url, status: 503 }))).toBe(false);
    expect(isTraceUnsupported(new Error("socket hang up"))).toBe(false);
  });
  test("the reader returns null for an unsupported method and rethrows a transient error", async () => {
    const mk = (e: Error) =>
      chainReader(
        {
          request: async () => {
            throw e;
          },
        } as unknown as PublicClient,
        C,
        () => {},
      );
    expect(await mk(new MethodNotFoundRpcError(new Error("x"))).trace(txOf(1))).toBeNull();
    await expect(
      mk(new HttpRequestError({ body, url, status: 429 })).trace(txOf(1)),
    ).rejects.toThrow();
  });
});
