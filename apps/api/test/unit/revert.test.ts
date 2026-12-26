import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { iLMSRMarketAbi } from "@closari/core";
import { type Address, createPublicClient, encodeErrorResult, http, type PublicClient } from "viem";
import { toApiError } from "../../src/errors.ts";
import { quoteAt } from "../../src/trade/quote.ts";
import { revertOf } from "../../src/trade/revert.ts";
import { stubChain } from "../support.ts";

const MARKET = `0x${"41".repeat(20)}` as Address;
const slippage = encodeErrorResult({ abi: iLMSRMarketAbi, errorName: "Slippage" });
type RpcError = { code: number; message: string; data?: string };

/** A node that answers every call with one error. viem makes its own error of it, as in production. */
describe("a node's failure is not the contract's answer", () => {
  let node: ReturnType<typeof Bun.serve>;
  let client: PublicClient;
  let error: RpcError;
  beforeAll(() => {
    node = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const { id } = (await req.json()) as { id: number };
        return Response.json({ jsonrpc: "2.0", id, error });
      },
    });
    client = createPublicClient({
      transport: http(`http://127.0.0.1:${node.port}`, { retryCount: 0 }),
    }) as PublicClient;
  });
  afterAll(() => {
    node.stop(true);
  });

  const req = {
    address: MARKET,
    abi: iLMSRMarketAbi,
    functionName: "quoteBuy",
    args: [0, 1n, MARKET],
  } as const;
  const failures = async (e: RpcError) => {
    error = e;
    const thrown = (p: Promise<unknown>) =>
      p.then(
        () => null,
        (x: unknown) => x,
      );
    return [
      await thrown(client.readContract(req)),
      await thrown(client.estimateContractGas(req as never)),
    ];
  };
  const quote = async (e: RpcError) => {
    error = e;
    const m = {
      address: MARKET,
      token: MARKET,
      dayId: 1,
      kind: 0,
      n: 2,
      bWad: 1n,
      openTs: 0,
      haltTs: 9,
      closeTs: 99,
      multiplier: 10n ** 18n,
    };
    const deps = { client, chain: stubChain(), chainId: 31_337 } as never;
    return quoteAt(deps, m, { outcome: 0, shares: 1n, side: "buy" }).then(
      () => null,
      (x: unknown) => toApiError(x),
    );
  };

  test.each([
    ["an internal error", { code: -32603, message: "Internal error" }],
    ["a block it does not have", { code: -32603, message: "header not found" }],
    ["its gas cap", { code: -32603, message: "gas required exceeds allowance (50000000)" }],
    ["a rate limit", { code: -32005, message: "too many requests" }],
  ] as [string, RpcError][])(
    "%s: no revert, and a quote answers with the RPC error",
    async (_, e) => {
      expect((await failures(e)).map(revertOf)).toEqual([null, null]);
      expect((await quote(e))?.code).toBe("UPSTREAM_RPC");
    },
  );

  test.each([
    ["with its data", { code: 3, message: "execution reverted", data: slippage }, "Slippage"],
    [
      "with its data under -32603",
      { code: -32603, message: "execution reverted", data: slippage },
      "Slippage",
    ],
    ["without data", { code: 3, message: "execution reverted" }, "unknown"],
  ] as [string, RpcError, string][])("a revert %s stays one, with its name", async (_, e, name) => {
    for (const f of (await failures(e)).map(revertOf))
      expect(name === "unknown" ? f !== null : f).toBe(name === "unknown" ? true : name);
    const q = await quote(e);
    expect(q?.code).toBe("SIMULATION_REVERTED");
  });
});
