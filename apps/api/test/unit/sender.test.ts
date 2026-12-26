// The relayer's nonces on a chain whose nodes do not count a transaction that waits at the sequencer (Base).
import { afterAll, describe, expect, setSystemTime, test } from "bun:test";
import { LIVE_CHAIN_ID } from "@closari/service";
import { fakeRpc } from "@closari/service/testing";
import {
  type Chain,
  HttpRequestError,
  type PublicClient,
  parseTransaction,
  RpcRequestError,
} from "viem";
import { foundry } from "viem/chains";
import { type Call, NONCE_KEPT_MS, TxSender } from "../../src/trade/sender.ts";

const call: Call = {
  address: `0x${"ab".repeat(20)}`,
  abi: [{ type: "function", name: "go", inputs: [], outputs: [], stateMutability: "nonpayable" }],
  functionName: "go",
  args: [],
};
// The wallet asks its node for the chain id before it signs.
const rpc = Object.assign(fakeRpc(), { chainId: foundry.id });
afterAll(() => rpc.stop());
function setup(chain: Chain = foundry) {
  const node = { count: 5, answer: undefined as Error | undefined };
  const client = {
    chain,
    simulateContract: async () => ({}),
    estimateContractGas: async () => 100_000n,
    getBlock: async () => ({ baseFeePerGas: 5_000_000n }),
    estimateFeesPerGas: async () => ({
      maxFeePerGas: 7_000_000n,
      maxPriorityFeePerGas: 1_000_000n,
    }),
    getTransactionCount: async () => node.count,
    sendRawTransaction: async () => {
      if (node.answer) throw node.answer;
      return `0x${"01".repeat(32)}`;
    },
  } as unknown as PublicClient;
  const sender = new TxSender({
    client,
    rpcUrl: rpc.url,
    key: `0x${"11".repeat(32)}`,
    gasMarginBps: 2_500,
    maxGas: 600_000n,
  });
  const next = async () => {
    const p = await sender.prepare(call);
    expect(parseTransaction(p.raw as `0x02${string}`).nonce).toBe(p.nonce);
    return p;
  };
  return { node, sender, next, client };
}
const lost = () => new HttpRequestError({ url: "https://rpc.example", status: 504 });
const refusal = () =>
  new RpcRequestError({
    body: {},
    url: "https://rpc.example",
    error: { code: -32000, message: "no" },
  });

describe("the relayer's next nonce", () => {
  test("goes on after a send that the node does not count yet, and follows the node once it is ahead", async () => {
    const { node, sender, next } = setup();
    const p = await next();
    await sender.broadcast(p);
    expect([p.nonce, (await next()).nonce]).toEqual([5, 6]);
    node.count = 9;
    expect((await next()).nonce).toBe(9);
  });

  test("a send whose answer was lost counts as used; one that a node refused does not", async () => {
    for (const [error, nonce] of [
      [lost(), 6],
      [refusal(), 5],
    ] as const) {
      const { node, sender, next } = setup();
      node.answer = error;
      await expect(sender.broadcast(await next())).rejects.toThrow();
      expect((await next()).nonce).toBe(nonce);
    }
  });

  test("after a while the chain knows better: a transaction that was dropped leaves no gap for good", async () => {
    const { sender, next } = setup();
    await sender.broadcast(await next());
    try {
      setSystemTime(new Date(Date.now() + NONCE_KEPT_MS + 1_000));
      expect((await next()).nonce).toBe(5);
    } finally {
      setSystemTime();
    }
  });
});

describe("the fee for the data on Base's parent chain", () => {
  const onBase = (read: () => Promise<bigint>) => {
    const s = setup({ ...foundry, id: LIVE_CHAIN_ID });
    Object.assign(s.client, { readContract: read });
    return s;
  };
  test("is part of what a relay can cost, with room for a rise; other chains have none", async () => {
    const plain = await setup().next();
    expect(plain.reserveWei).toBe(plain.gas * plain.maxFeePerGas);
    Object.assign(rpc, { chainId: LIVE_CHAIN_ID });
    try {
      const p = await onBase(async () => 4_000_000_000n).next();
      expect(p.reserveWei).toBe(p.gas * p.maxFeePerGas + 6_000_000_000n);
      const unread = onBase(() => Promise.reject(new Error("no answer")));
      await expect(unread.next()).rejects.toThrow("no answer");
    } finally {
      Object.assign(rpc, { chainId: foundry.id });
    }
  });
});
