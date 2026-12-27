import { describe, expect, test } from "bun:test";
import { housePoolAbi, iLMSRMarketAbi, lMSRMarketAbi } from "@closari/core";
import {
  type Address,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  EstimateGasExecutionError,
  encodeErrorResult,
  getAddress,
  type Hex,
  InsufficientFundsError,
  type PublicClient,
  UserRejectedRequestError,
  WaitForTransactionReceiptTimeoutError,
  type WalletClient,
} from "viem";
import {
  type Call,
  decodeRevert,
  ERROR_TEXT,
  NO_GAS_TEXT,
  REPLACED_TEXT,
  SENT_TEXT,
  sendCall,
  TxError,
  type TxStep,
  toTxError,
  waitForHash,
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

describe("decodeRevert", () => {
  test("decodes a known error by name", () => {
    expect(decodeRevert(slippage())).toEqual({
      name: "Slippage",
      text: ERROR_TEXT.Slippage as string,
    });
  });
  test("decodes an error from another contract against the union of core ABIs", () => {
    // InsufficientFreeCash is a HousePool error, not in the market ABI the call used
    const data = encodeErrorResult({ abi: housePoolAbi, errorName: "InsufficientFreeCash" });
    expect(decodeRevert(revertOf(data))).toEqual({
      name: "InsufficientFreeCash",
      text: ERROR_TEXT.InsufficientFreeCash as string,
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
    for (const k of ["Halted", "Slippage", "CorporateActionVisible"]) {
      expect(ERROR_TEXT[k]).toBeDefined();
    }
    expect(ERROR_TEXT.AwaitingOpen).toBeUndefined(); // that market kind is gone (Chainlink settlement spec §5)
    for (const k of [
      "PriceOutOfBounds",
      "InsufficientFreeCash",
      "InsufficientStake",
      "DepositCapReached",
      "DepositsFrozen",
      "NotDepositor",
      "RequestTooSmall",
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
    waitFails?: boolean;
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
      if (o.waitFails) throw new WaitForTransactionReceiptTimeoutError({ hash: a.hash });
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
  const gate = { check() {}, ask() {}, decided() {} };
  return { log, writes, d: { reader, wallet, account: ACCOUNT as Address, gate } };
}

describe("preparation failures", () => {
  test("insufficient funds reads as a network fee shortfall", async () => {
    const funds = new EstimateGasExecutionError(new InsufficientFundsError(), {
      account: undefined,
    });
    const s = stubs({ simulate: () => Promise.reject(funds) });
    const steps: TxStep[] = [];
    await expect(
      sendCall(s.d, call, "Buy shares", (x) => steps.push({ ...x })),
    ).rejects.toMatchObject({
      kind: "wallet",
      message: NO_GAS_TEXT,
    });
    expect(steps.at(-1)).toMatchObject({ status: "failed", error: NO_GAS_TEXT });
    expect(
      toTxError({ message: "insufficient funds for gas * price + value" }, "wallet").message,
    ).toBe(NO_GAS_TEXT);
  });
  test("any other non-revert failure reads as could not be prepared", async () => {
    const s = stubs({ simulate: () => Promise.reject(new Error("socket hang up")) });
    await expect(sendCall(s.d, call, "Buy shares", () => {})).rejects.toMatchObject({
      kind: "network",
      message: "The transaction could not be prepared.",
    });
    expect(s.log).toEqual(["simulate"]);
  });
});

describe("sendCall", () => {
  test("simulates, estimates, sends with the margin and waits", async () => {
    const s = stubs();
    const steps: TxStep[] = [];
    const r = await sendCall(s.d, call, "Buy shares", (x) => steps.push({ ...x }));
    expect(r.status).toBe("success");
    expect(s.log).toEqual(["simulate", "estimate", "write", "wait"]);
    const w = s.writes[0] as Record<string, unknown>;
    expect(w.gas).toBe(205_000n);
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

describe("a transaction whose wait is over", () => {
  /** The node after the wait: `receipts` are its answers about the receipt, null for "not found". */
  const after = (receipts: (null | "success" | "reverted")[], used = [0]) => {
    const s = stubs({ waitFails: true });
    let asked = 0;
    let counted = 0;
    const reader = {
      ...s.d.reader,
      getTransactionReceipt: async () => {
        const status = receipts[Math.min(asked++, receipts.length - 1)];
        if (!status) throw new Error("not found");
        return { status, blockNumber: 9n, transactionHash: HASH, to: MARKET };
      },
      getTransaction: async () => ({ from: ACCOUNT, nonce: 4 }),
      getTransactionCount: async () => used[Math.min(counted++, used.length - 1)],
    } as unknown as PublicClient;
    const steps: TxStep[] = [];
    const wait = waitForHash({ reader }, HASH, "Deposit", (x) => steps.push({ ...x }), {
      followMs: 5,
    }).catch((e) => e);
    return { steps, wait, asked: () => asked };
  };
  const until = async (is: () => boolean) => {
    for (let i = 0; i < 200 && !is(); i++) await new Promise((r) => setTimeout(r, 5));
    expect(is()).toBe(true);
  };

  test("is asked for further, and its row says in the end what became of it", async () => {
    for (const [answer, status] of [
      ["success", "confirmed"],
      ["reverted", "reverted"],
    ] as const) {
      const t = after([null, null, answer]);
      expect(await t.wait).toMatchObject({ kind: "network", hash: HASH });
      expect(t.steps.map((s) => s.status)).toEqual(["sent", "unknown"]);
      await until(() => t.steps.length === 3);
      expect(t.steps[2]).toMatchObject({ status, block: 9, id: t.steps[0]?.id });
      // Nothing is asked after that.
      const n = t.asked();
      await new Promise((r) => setTimeout(r, 40));
      expect(t.asked()).toBe(n);
    }
  });

  test("was replaced by another one: said after a second look", async () => {
    const t = after([null], [4, 5, 4, 5, 5]);
    await t.wait;
    await until(() => t.steps.length === 3);
    expect(t.steps[2]).toMatchObject({ status: "failed", error: REPLACED_TEXT });
    expect(t.asked()).toBe(5);
  });
});

describe("waitForHash", () => {
  test("a wait that times out is unknown, keeps the hash and is never failed", async () => {
    const s = stubs({ waitFails: true });
    const steps: TxStep[] = [];
    const err = await waitForHash(s.d, HASH, "Deposit", (x) => steps.push({ ...x })).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(TxError);
    expect((err as TxError).hash).toBe(HASH);
    expect((err as TxError).message).toBe(SENT_TEXT);
    expect(steps.map((x) => x.status)).toEqual(["sent", "unknown"]);
    expect(steps[1]).toMatchObject({ hash: HASH, error: SENT_TEXT });
  });
  test("sendCall shows a lost receipt as unknown", async () => {
    const s = stubs({ waitFails: true });
    const steps: TxStep[] = [];
    await expect(
      sendCall(s.d, call, "Buy shares", (x) => steps.push({ ...x })),
    ).rejects.toBeInstanceOf(TxError);
    expect(steps.map((x) => x.status)).toEqual(["wallet", "sent", "unknown"]);
  });
  test("a verify rejection with a TxError is failed; a verify read error is unknown", async () => {
    const s = stubs();
    const steps: TxStep[] = [];
    const bad = () => Promise.reject(new TxError("revert", null, "not filled."));
    await expect(
      waitForHash(s.d, HASH, "Buy shares", (x) => steps.push({ ...x }), { verify: bad }),
    ).rejects.toMatchObject({ message: "not filled." });
    expect(steps.at(-1)?.status).toBe("failed");
    const lost = () => Promise.reject(new Error("rpc down"));
    const err = await waitForHash(s.d, HASH, "Buy shares", (x) => steps.push({ ...x }), {
      verify: lost,
    }).catch((e) => e);
    expect((err as TxError).hash).toBe(HASH);
    expect(steps.at(-1)?.status).toBe("unknown");
  });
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
