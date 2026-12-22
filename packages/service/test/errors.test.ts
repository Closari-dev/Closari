import { describe, expect, test } from "bun:test";
import { settlementOracleAbi } from "@closari/core";
import { ContractFunctionRevertedError } from "viem";
import { revertName } from "../src/errors.ts";

/** viem's error for a revert that comes with a text and no data; the text can be the node's own. */
const reverted = (message: string) =>
  new ContractFunctionRevertedError({
    abi: settlementOracleAbi,
    functionName: "settleClose",
    message,
  });

describe("revertName on a revert known only by its text", () => {
  test("keeps a short text", () => {
    expect(revertName(reverted("execution reverted"))).toBe("Error(execution reverted)");
  });

  test("blanks URLs and cuts a long text", () => {
    const url = "https://rpc.example.invalid/v2/k3yS3cr3tValue";
    expect(revertName(reverted(`Internal error at ${url} now`))).toBe(
      "Error(Internal error at <url> now)",
    );
    const name = revertName(reverted("z ".repeat(50_000))) ?? "";
    expect(name).toStartWith("Error(z z ");
    expect(name.length).toBeLessThan(320);
  });
});
