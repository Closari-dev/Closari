import { describe, expect, test } from "bun:test";
import { HermesAuthError, HermesError } from "@closari/hermes";
import {
  BaseError,
  ContractFunctionRevertedError,
  encodeErrorResult,
  HttpRequestError,
} from "viem";
import { ERROR_ABI, withErrors } from "../../src/abis.ts";
import { classify, revertName } from "../../src/errors.ts";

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
    expect(classify(reverted("TierNotHigher")).cls).toBe("benign");
    expect(classify(reverted("FeesFirst"))).toMatchObject({ cls: "retry", name: "FeesFirst" });
    expect(
      classify(reverted("NoMarketsOpened", ["0x0000000000000000000000000000000000000001", 7])).cls,
    ).toBe("retry");
    expect(classify(reverted("BadRound"))).toMatchObject({ cls: "alert", name: "BadRound" });
    expect(
      classify(new HttpRequestError({ url: "http://x", body: {}, details: "ECONNREFUSED" })).cls,
    ).toBe("retry");
    expect(classify(new HermesAuthError(401))).toMatchObject({
      cls: "alert",
      name: "HermesAuthError",
    });
    expect(classify(new HermesError(502, "bad gateway"))).toMatchObject({
      cls: "retry",
      name: "HermesError",
    });
    expect(classify(new Error("weird")).cls).toBe("alert");
  });

  test("revertName reads a decoded error", () => {
    expect(revertName(reverted("QueuePending"))).toBe("QueuePending");
    expect(revertName(new Error("x"))).toBeUndefined();
  });
});
