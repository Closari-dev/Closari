import { describe, expect, test } from "bun:test";
import {
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  type Hex,
} from "viem";
import { ERROR_ABI, housePoolAbi } from "../../src/abis.ts";
import { createAlerts } from "../../src/alerts.ts";
import { Executor } from "../../src/executor.ts";
import { jsonLogger } from "../../src/log.ts";
import type { Action } from "../../src/planner.ts";
import { addr, snap } from "./fixtures.ts";

const POOL = addr(0xb001);
const MARKET = addr(0x1000);
const HASH = `0x${"11".repeat(32)}` as Hex;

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

/** An executor over fake clients: `sims` are the outcomes of successive simulations (an error throws). */
function harness(receipt: { status: string; logs: unknown[] }, sims: (Error | null)[] = []) {
  const alerts = createAlerts({ log: jsonLogger(() => {}), clock: () => 0 });
  let n = 0;
  const client = {
    simulateContract: async (p: Record<string, unknown>) => {
      const r = sims[n++] ?? null;
      if (r) throw r;
      return { request: p };
    },
    estimateContractGas: async () => 100_000n,
    waitForTransactionReceipt: async () => ({ ...receipt, gasUsed: 90_000n }),
  };
  const wallet = { writeContract: async () => HASH };
  const ex = new Executor({
    clients: { client, wallet, account: { address: addr(0xc0) }, chainId: 31337 } as never,
    contracts: { pool: POOL } as never,
    prices: {} as never,
    log: jsonLogger(() => {}),
    alerts,
    cfg: { txTimeoutSeconds: 30 } as never,
  });
  return { ex, alerts, simulations: () => n };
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
      hash: HASH,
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
});
