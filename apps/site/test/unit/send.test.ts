import { describe, expect, test } from "bun:test";
import { housePoolAbi, iLMSRMarketAbi, lMSRMarketAbi } from "@closari/core";
import {
  type Address,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  encodeErrorResult,
  getAddress,
  type Hex,
  type PublicClient,
  UserRejectedRequestError,
  type WalletClient,
} from "viem";
import {
  type Call,
  decodeRevert,
  ERROR_TEXT,
  GAS_MARGIN_BPS,
  sendCall,
  TxError,
  type TxStep,
  toTxError,
  waitForHash,
  withMargin,
} from "../../src/live/tx/send.ts";

const MARKET = getAddress("0x1111111111111111111111111111111111111111");
const ACCOUNT = getAddress("0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
const HASH: Hex = `0xabc${"0".repeat(61)}`;

function revertOf(data: Hex) {
  const inner = new ContractFunctionRevertedError({
    abi: iLMSRMarketAbi,
    data,
    functionName: "buy",
  });
  return new ContractFunctionExecutionError(inner, {
    abi: iLMSRMarketAbi,
    functionName: "buy",
    args: [],
  });
}
const slippage = () => revertOf(encodeErrorResult({ abi: iLMSRMarketAbi, errorName: "Slippage" }));

describe("withMargin", () => {
  test("adds 25% rounded up", () => {
    expect(withMargin(100_000n)).toBe(125_000n);
    expect(withMargin(3n)).toBe(4n);
    expect(withMargin(100_000n, 2000)).toBe(120_000n);
  });
  test("refuses a margin below 20%", () => {
    expect(() => withMargin(1n, 1999)).toThrow(RangeError);
    expect(GAS_MARGIN_BPS).toBeGreaterThanOrEqual(2000);
    expect(GAS_MARGIN_BPS).toBe(2500);
  });
});

describe("decodeRevert", () => {
  test("decodes a known error by name", () => {
    expect(decodeRevert(slippage())).toEqual({
      name: "Slippage",
      text: ERROR_TEXT.Slippage as string,
    });
  });
  test("decodes an error from another contract against the union of core ABIs", () => {
    // DepositsFrozen is a HousePool error, not in the market ABI the call used
    const data = encodeErrorResult({ abi: housePoolAbi, errorName: "DepositsFrozen" });
    expect(decodeRevert(revertOf(data))).toEqual({
      name: "DepositsFrozen",
      text: ERROR_TEXT.DepositsFrozen as string,
    });
  });
  test("an unknown selector gives name null and shows the selector", () => {
    const r = decodeRevert(revertOf("0xdeadbeef"));
    expect(r.name).toBeNull();
    expect(r.text).toContain("0xdeadbeef");
  });
  test("every ERROR_TEXT entry is a short plain sentence", () => {
    for (const [k, v] of Object.entries(ERROR_TEXT)) {
      expect(k.length).toBeGreaterThan(0);
      expect(v.endsWith(".")).toBe(true);
      expect(v.length).toBeLessThan(140);
    }
    for (const k of [
      "Halted",
      "Slippage",
      "AwaitingOpen",
      "CorporateActionVisible",
      "LateHourCap",
    ]) {
      expect(ERROR_TEXT[k]).toBeDefined();
    }
    for (const k of [
      "PriceOutOfBounds",
      "DepositsFrozen",
      "InsufficientFreeCash",
      "InsufficientStake",
    ]) {
      expect(ERROR_TEXT[k]).toBeDefined();
    }
  });
});

describe("toTxError", () => {
  test("code 4001 directly is cancelled", () => {
    const e = toTxError({ code: 4001, message: "nope" }, "wallet");
    expect(e).toBeInstanceOf(TxError);
    expect(e.kind).toBe("cancelled");
    expect(e.message).toBe("Cancelled in the wallet");
  });
  test("code 4001 as cause is cancelled", () => {
    const e = toTxError({ message: "outer", cause: { code: 4001 } }, "wallet");
    expect(e.kind).toBe("cancelled");
    expect(e.message).toBe("Cancelled in the wallet");
  });
  test("a viem UserRejectedRequestError deep in the chain is cancelled", () => {
    const deep = new ContractFunctionExecutionError(
      new UserRejectedRequestError(new Error("user said no")),
      { abi: lMSRMarketAbi, functionName: "buy", args: [] },
    );
    expect(toTxError(deep, "wallet").kind).toBe("cancelled");
  });
  test("a revert is kind revert with the decoded name", () => {
    const e = toTxError(slippage(), "network");
    expect(e.kind).toBe("revert");
    expect(e.errorName).toBe("Slippage");
    expect(e.message).toBe(ERROR_TEXT.Slippage as string);
  });
  test("anything else keeps the stage", () => {
    expect(toTxError(new Error("x"), "network").kind).toBe("network");
    expect(toTxError(new Error("x"), "wallet").kind).toBe("wallet");
  });
});

const call: Call = {
  address: MARKET,
  abi: lMSRMarketAbi,
  functionName: "buy",
  args: [1, 100n, 200n, 300n, MARKET],
};

function stubs(
  o: {
    simulate?: () => Promise<unknown>;
    status?: "success" | "reverted";
    write?: () => Promise<Hex>;
  } = {},
) {
  const log: string[] = [];
  const writes: Record<string, unknown>[] = [];
  const reader = {
    simulateContract: async (a: Record<string, unknown>) => {
      log.push("simulate");
      expect(a.account).toBe(ACCOUNT);
      return o.simulate ? o.simulate() : { result: 0n, request: {} };
    },
    estimateContractGas: async (a: Record<string, unknown>) => {
      log.push("estimate");
      expect(a.account).toBe(ACCOUNT);
      return 100_000n;
    },
    waitForTransactionReceipt: async (a: { hash: Hex }) => {
      log.push("wait");
      expect(a.hash).toBe(HASH);
      return { status: o.status ?? "success", blockNumber: 7n, transactionHash: HASH, to: MARKET };
    },
  } as unknown as PublicClient;
  const wallet = {
    chain: { id: 31337 },
    writeContract: async (a: Record<string, unknown>) => {
      log.push("write");
      writes.push(a);
      return o.write ? o.write() : HASH;
    },
  } as unknown as WalletClient;
  return { log, writes, d: { reader, wallet, account: ACCOUNT as Address } };
}

describe("sendCall", () => {
  test("simulates, estimates, sends with the margin and waits", async () => {
    const s = stubs();
    const steps: TxStep[] = [];
    const r = await sendCall(s.d, call, "Buy shares", (x) => steps.push({ ...x }));
    expect(r.status).toBe("success");
    expect(s.log).toEqual(["simulate", "estimate", "write", "wait"]);
    const w = s.writes[0] as Record<string, unknown>;
    expect(w.gas).toBe(125_000n);
    expect(w.account).toBe(ACCOUNT);
    expect(w.chain).toEqual({ id: 31337 });
    expect(w.functionName).toBe("buy");
    expect(w.address).toBe(MARKET);
    expect(w.args).toEqual(call.args);
    expect(steps.map((x) => x.status)).toEqual(["wallet", "sent", "confirmed"]);
    expect(steps[2]?.block).toBe(7);
    expect(steps[1]?.hash).toBe(HASH);
    expect(new Set(steps.map((x) => x.id)).size).toBe(1);
    expect(steps.every((x) => x.label === "Buy shares")).toBe(true);
  });
  test("a simulation revert never reaches the wallet", async () => {
    const s = stubs({ simulate: () => Promise.reject(slippage()) });
    const steps: TxStep[] = [];
    const p = sendCall(s.d, call, "Buy shares", (x) => steps.push({ ...x }));
    await expect(p).rejects.toBeInstanceOf(TxError);
    await p.catch((e: TxError) => {
      expect(e.kind).toBe("revert");
      expect(e.errorName).toBe("Slippage");
    });
    expect(s.log).toEqual(["simulate"]);
    expect(steps.at(-1)?.status).toBe("failed");
    expect(steps.at(-1)?.error).toBe(ERROR_TEXT.Slippage as string);
  });
  test("a wallet rejection is cancelled", async () => {
    const s = stubs({ write: () => Promise.reject({ code: 4001 }) });
    const steps: TxStep[] = [];
    const p = sendCall(s.d, call, "Buy shares", (x) => steps.push({ ...x }));
    await expect(p).rejects.toMatchObject({
      kind: "cancelled",
      message: "Cancelled in the wallet",
    });
    expect(steps.map((x) => x.status)).toEqual(["wallet", "cancelled"]);
  });
  test("a reverted receipt throws a revert TxError", async () => {
    const s = stubs({ status: "reverted" });
    const steps: TxStep[] = [];
    await expect(
      sendCall(s.d, call, "Buy shares", (x) => steps.push({ ...x })),
    ).rejects.toMatchObject({
      kind: "revert",
    });
    expect(steps.map((x) => x.status)).toEqual(["wallet", "sent", "reverted"]);
  });
});

describe("waitForHash", () => {
  test("refuses a receipt sent to another contract when `to` is given", async () => {
    const s = stubs();
    const steps: TxStep[] = [];
    const other = getAddress("0x2222222222222222222222222222222222222222");
    await expect(
      waitForHash(s.d, HASH, "Buy shares", (x) => steps.push({ ...x }), { to: other }),
    ).rejects.toMatchObject({ kind: "revert" });
    expect(steps.at(-1)?.status).toBe("failed");
  });
  test("confirms a matching receipt", async () => {
    const s = stubs();
    const steps: TxStep[] = [];
    const r = await waitForHash(s.d, HASH, "Buy shares", (x) => steps.push({ ...x }), {
      to: MARKET.toLowerCase() as Address,
    });
    expect(r.blockNumber).toBe(7n);
    expect(steps.map((x) => x.status)).toEqual(["sent", "confirmed"]);
  });
});
