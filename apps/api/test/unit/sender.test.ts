// The relayer's nonces on a chain whose nodes do not count a transaction that waits at the sequencer (Base).
import { describe, expect, setSystemTime, test } from "bun:test";
import { LIVE_CHAIN_ID } from "@closari/service";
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
function setup(chain: Chain = foundry) {
  const node = { count: 5, answer: undefined as Error | undefined, got: [] as string[] };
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
    sendRawTransaction: async (t: { serializedTransaction: string }) => {
      node.got.push(t.serializedTransaction);
      if (node.answer) throw node.answer;
      return `0x${"01".repeat(32)}`;
    },
  } as unknown as PublicClient;
  const sender = new TxSender({
    client,
    key: `0x${"11".repeat(32)}`,
    gasMarginBps: 2_500,
    maxGas: 600_000n,
  });
  const next = async () => {
    const p = await sender.prepare(call);
    const t = parseTransaction(p.raw as `0x02${string}`);
    expect([t.nonce, t.chainId]).toEqual([p.nonce, chain.id]);
    return p;
  };
  return { node, sender, next, client };
}
const lost = () => new HttpRequestError({ url: "https://rpc.example", status: 504 });
const refusal = (message = "no") =>
  new RpcRequestError({
    body: {},
    url: "https://rpc.example",
    error: { code: -32000, message },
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

  test("one that a node refused is not used; one that it says is taken is", async () => {
    for (const [message, nonce] of [
      ["no", 5],
      ["nonce too low", 6],
      ["replacement transaction underpriced", 6],
    ] as const) {
      const { node, sender, next } = setup();
      node.answer = refusal(message);
      await expect(sender.broadcast(await next())).rejects.toThrow();
      node.answer = undefined;
      expect((await next()).nonce).toBe(nonce);
    }
  });

  test("a send whose answer was lost goes out again, the same bytes, before anything is built on its nonce", async () => {
    const { node, sender, next } = setup();
    const p = await next();
    node.answer = lost();
    await expect(sender.broadcast(p)).rejects.toThrow();
    // Still no answer: nothing is signed that could wait behind a gap.
    await expect(next()).rejects.toThrow();
    node.answer = undefined;
    node.got.length = 0;
    expect((await next()).nonce).toBe(6);
    expect(node.got).toEqual([p.raw]);
    // It is known now, and not sent a third time.
    expect((await next()).nonce).toBe(6);
    expect(node.got).toHaveLength(1);
    // The node knew it all along, or its nonce is used: the same.
    for (const [message, nonce] of [
      ["already known", 6],
      ["nonce too low", 6],
      ["intrinsic gas too low", 5],
    ] as const) {
      const x = setup();
      const lostOne = await x.next();
      x.node.answer = lost();
      await expect(x.sender.broadcast(lostOne)).rejects.toThrow();
      x.node.answer = refusal(message);
      expect((await x.next()).nonce).toBe(nonce);
    }
  });

  test("while orders keep coming, one that never arrived is replaced after a while, and those behind it keep theirs", async () => {
    const { node, sender, next } = setup();
    const start = Date.now();
    try {
      const nonces: number[] = [];
      // The chain counts none of them: the one at 5 is lost, and the rest wait behind it.
      for (let s = 0; s <= 25; s += 5) {
        setSystemTime(new Date(start + s * 1_000));
        const p = await next();
        nonces.push(p.nonce);
        await sender.broadcast(p);
      }
      expect(nonces).toEqual([5, 6, 7, 8, 5, 9]);
      node.count = 10;
      expect((await next()).nonce).toBe(10);
    } finally {
      setSystemTime();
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
    const p = await onBase(async () => 4_000_000_000n).next();
    expect(p.reserveWei).toBe(p.gas * p.maxFeePerGas + 6_000_000_000n);
    const unread = onBase(() => Promise.reject(new Error("no answer")));
    await expect(unread.next()).rejects.toThrow("no answer");
  });
});
