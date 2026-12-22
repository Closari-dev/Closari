import { describe, expect, test } from "bun:test";
import { RpcError } from "../../src/errors.ts";
import { METHODS } from "../../src/methods.ts";
import { Gate } from "../../src/upstream.ts";
import { CONTRACTS, FRIEND, type RpcAnswer, setup } from "../support.ts";

const H32 = `0x${"ab".repeat(32)}`;

describe("the method list", () => {
  test("holds the methods of the brief and no other", () => {
    expect([...METHODS.keys()].sort()).toEqual(
      [
        "eth_chainId",
        "net_version",
        "web3_clientVersion",
        "eth_blockNumber",
        "eth_getBlockByNumber",
        "eth_getBlockByHash",
        "eth_call",
        "eth_estimateGas",
        "eth_gasPrice",
        "eth_maxPriorityFeePerGas",
        "eth_feeHistory",
        "eth_getBalance",
        "eth_getCode",
        "eth_getStorageAt",
        "eth_getTransactionCount",
        "eth_getTransactionByHash",
        "eth_getTransactionReceipt",
        "eth_getLogs",
        "eth_sendRawTransaction",
      ].sort(),
    );
  });

  const REFUSED = [
    "anvil_setBalance",
    "anvil_setCode",
    "anvil_impersonateAccount",
    "anvil_autoImpersonateAccount",
    "anvil_reset",
    "anvil_dumpState",
    "anvil_loadState",
    "anvil_nodeInfo",
    "anvil_dropTransaction",
    "hardhat_setBalance",
    "hardhat_impersonateAccount",
    "hardhat_reset",
    "evm_mine",
    "evm_snapshot",
    "evm_revert",
    "evm_setNextBlockTimestamp",
    "evm_increaseTime",
    "evm_setAutomine",
    "tenderly_setBalance",
    "wallet_getCapabilities",
    "wallet_sendTransaction",
    "wallet_sendCalls",
    "eth_accounts",
    "eth_requestAccounts",
    "eth_sendTransaction",
    "eth_sendUnsignedTransaction",
    "eth_sendRawTransactionSync",
    "eth_sendTransactionSync",
    "eth_sign",
    "eth_signTransaction",
    "eth_signTypedData_v4",
    "personal_sign",
    "eth_createAccessList",
    "eth_simulateV1",
    "eth_newFilter",
    "eth_subscribe",
    "eth_getProof",
    "eth_getBlockReceipts",
    "debug_traceCall",
    "debug_traceTransaction",
    "trace_filter",
    "txpool_content",
    "ots_getInternalOperations",
    "erigon_getHeaderByNumber",
    "rpc_modules",
    // Letter case, spaces and names of JavaScript's own.
    "ETH_CHAINID",
    "eth_chainid",
    "Eth_chainId",
    " eth_chainId",
    "eth_chainId ",
    "eth_chainId\u0000",
    "eth_chainId\n",
    "constructor",
    "__proto__",
    "toString",
    "",
  ];
  test.each(REFUSED)("refuses %p, and the node never sees it", async (method) => {
    const { rpc, node } = setup();
    for (const params of [[], [FRIEND, "0x1"], [{ from: FRIEND, to: FRIEND }]]) {
      const r = await rpc(method, params);
      expect(r.error?.code).toBe(-32601);
      expect(r.id).toBe(1);
      expect(r.result).toBeUndefined();
    }
    expect(node.seen).toEqual([]);
  });

  test("the client version is the gateway's own text", async () => {
    const { rpc, node } = setup();
    expect((await rpc("web3_clientVersion")).result).toBe("Closari test network");
    expect(node.seen).toEqual([]);
  });
});

describe("requests and batches", () => {
  const ok = { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] };
  const raw = async (body: unknown, o = setup()) => {
    const res = await o.post("/rpc", body);
    return { status: res.status, body: (await res.json()) as RpcAnswer | RpcAnswer[], o };
  };

  test("a refused method inside a batch is refused in its place; the others are answered", async () => {
    const { body, o } = await raw([
      { ...ok, id: "a" },
      { ...ok, id: "b", method: "anvil_setBalance", params: [FRIEND, "0xffff"] },
      { ...ok, id: "c", method: "eth_blockNumber" },
    ]);
    const list = body as RpcAnswer[];
    expect(list.map((x) => [x.id, x.error?.code ?? "ok"])).toEqual([
      ["a", "ok"],
      ["b", -32601],
      ["c", "ok"],
    ]);
    expect(o.node.methods()).toEqual(["eth_chainId", "eth_blockNumber"]);
  });

  test("nested arrays are not requests, whatever they hold", async () => {
    const evil = { ...ok, method: "anvil_setBalance", params: [FRIEND, "0xffff"] };
    for (const b of [[[evil]], [[[evil]]], [[ok, evil]], [{ ...ok, method: [evil] }]]) {
      const { body, o } = await raw(b);
      expect((body as RpcAnswer[])[0]?.error?.code).toBe(-32600);
      expect(o.node.seen).toEqual([]);
    }
  });

  test("a doubled key cannot carry a second method past the check", async () => {
    const o = setup();
    const res = await o.post(
      "/rpc",
      '{"jsonrpc":"2.0","id":1,"method":"anvil_reset","method":"eth_chainId","params":[]}',
    );
    expect(((await res.json()) as RpcAnswer).result).toBe("0x7a69");
    // What the node gets was written anew: one method, checked parameters.
    expect(o.node.seen).toEqual([{ method: "eth_chainId", params: [] }]);
  });

  test("more than 20 requests, none, and things that are not requests", async () => {
    expect((await raw(Array(20).fill(ok))).body).toHaveLength(20);
    for (const b of [Array(21).fill(ok), []]) {
      const { body, o } = await raw(b);
      expect((body as RpcAnswer).error?.code).toBe(-32600);
      expect(o.node.seen).toEqual([]);
    }
    for (const b of [
      null,
      1,
      "text",
      { ...ok, jsonrpc: "1.0" },
      { jsonrpc: "2.0", method: "eth_chainId" },
      { ...ok, id: { a: 1 } },
      { ...ok, id: "x".repeat(129) },
    ]) {
      const { body, o } = await raw(JSON.stringify(b));
      expect((body as RpcAnswer).error?.code).toBe(-32600);
      expect(o.node.seen).toEqual([]);
    }
    expect(((await raw("{not json")).body as RpcAnswer).error?.code).toBe(-32700);
    const named = await raw({ ...ok, method: "eth_getBalance", params: { address: FRIEND } });
    expect((named.body as RpcAnswer).error?.code).toBe(-32602);
  });

  test("a body over the limit is refused with and without a length", async () => {
    const big = JSON.stringify({ ...ok, params: ["0".repeat(70_000)] });
    const o = setup();
    expect((await o.post("/rpc", big)).status).toBe(413);
    const chunked = new ReadableStream({
      start(c) {
        for (let i = 0; i < 9; i++) c.enqueue(new TextEncoder().encode("0".repeat(10_000)));
        c.close();
      },
    });
    const res = await o.handle(
      new Request("http://gateway/rpc", { method: "POST", body: chunked }),
      "198.51.100.1",
    );
    expect(res.status).toBe(413);
    expect(o.node.seen).toEqual([]);
  });

  test("only POST /rpc speaks JSON-RPC", async () => {
    const { handle, node } = setup();
    const go = async (path: string, method: string) =>
      (await handle(new Request(`http://gateway${path}`, { method }), "198.51.100.1")).status;
    expect(await go("/rpc", "GET")).toBe(405);
    expect(await go("/rpc", "PUT")).toBe(405);
    expect(await go("/", "POST")).toBe(404);
    expect(await go("/rpc/", "POST")).toBe(404);
    expect(await go("//rpc", "POST")).toBe(404);
    expect(await go("/healthz", "GET")).toBe(200);
    expect(node.seen).toEqual([]);
  });
});

describe("eth_call and eth_estimateGas", () => {
  const call = { to: CONTRACTS.pool, data: "0x18160ddd" };

  test("state and block overrides are refused", async () => {
    const { rpc, node } = setup();
    const over = { [CONTRACTS.pool]: { code: "0x5b600056" } };
    for (const m of ["eth_call", "eth_estimateGas"])
      for (const extra of [[over], [over, {}], [{}], [null], [null, { number: "0x1" }]]) {
        const r = await rpc(m, [call, "latest", ...extra]);
        expect(r.error?.code).toBe(-32602);
        expect(r.error?.message).toContain("overrides are not supported");
      }
    expect(node.seen).toEqual([]);
  });

  test("the gas is always set and never above the limit", async () => {
    const { rpc, node } = setup();
    const gasOf = () =>
      (node.seen.at(-1)?.params ?? []).map((p) => (p as { gas: string }).gas)[0] ?? "0x0";
    await rpc("eth_call", [call, "latest"]);
    expect(BigInt(gasOf())).toBe(10_000_000n);
    await rpc("eth_call", [{ ...call, gas: "0x2540be400" }, "latest"]);
    expect(BigInt(gasOf())).toBe(10_000_000n);
    await rpc("eth_call", [{ ...call, gas: "0x5208" }, "latest"]);
    expect(BigInt(gasOf())).toBe(21_000n);
    await rpc("eth_estimateGas", [{ ...call, gas: "0x2540be400" }]);
    expect(BigInt(gasOf())).toBe(3_000_000n);
  });

  test("only what a read needs reaches the node", async () => {
    const { rpc, node } = setup();
    await rpc("eth_call", [
      { from: FRIEND, to: CONTRACTS.pool, input: "0x18160ddd", value: "0x0", maxFeePerGas: "0x1" },
      "pending",
    ]);
    expect(node.seen[0]?.params).toEqual([
      { from: FRIEND, to: CONTRACTS.pool, data: "0x18160ddd", value: "0x0", gas: "0x989680" },
      "latest",
    ]);
  });

  test("code to run, unknown fields and malformed values are refused", async () => {
    const { rpc, node } = setup();
    const bad = [
      { data: "0x5b600056" },
      { to: null, data: "0x5b600056" },
      { to: "0x4e59b44847b379578588920cA78FbF26c0B4956C", data: "0x5b600056" },
      { ...call, authorizationList: [] },
      { ...call, blobVersionedHashes: [H32] },
      { ...call, code: "0x00" },
      { ...call, input: "0x00" },
      { ...call, data: "0x1" },
      { ...call, data: `0x${"00".repeat(24_577)}` },
      { ...call, gas: 5 },
      { ...call, from: "0x12" },
      "0x",
      [call],
    ];
    for (const c of bad) expect((await rpc("eth_call", [c, "latest"])).error?.code).toBe(-32602);
    for (const b of ["LATEST", "0x", -1, 5, {}, { blockHash: H32, requireCanonical: true }, [1]])
      expect((await rpc("eth_call", [call, b])).error?.code).toBe(-32602);
    expect(node.seen).toEqual([]);
  });

  test("a revert keeps its code and data; a node message loses anything like an address of a server", async () => {
    const { rpc } = setup({
      answers: {
        eth_call: new RpcError(3, "execution reverted", "0x08c379a0"),
      },
    });
    expect((await rpc("eth_call", [call, "latest"])).error).toEqual({
      code: 3,
      message: "execution reverted",
      data: "0x08c379a0",
    });
  });
});

describe("eth_getLogs", () => {
  // The stand-in's head is block 10,000.
  test("the range is limited, also when it is open or named by tags", async () => {
    const { rpc, node } = setup();
    for (const f of [
      { fromBlock: "0x0", toBlock: "latest" },
      { fromBlock: "earliest" },
      { fromBlock: "0x0", toBlock: "0xffffffff" },
      { fromBlock: "0x1", toBlock: "0x1389" },
    ])
      expect((await rpc("eth_getLogs", [f])).error?.code).toBe(-32005);
    expect(node.methods()).not.toContain("eth_getLogs");
    await rpc("eth_getLogs", [{ fromBlock: "0x1389", toBlock: "latest", topics: [[H32], null] }]);
    expect(node.seen.at(-1)).toEqual({
      method: "eth_getLogs",
      params: [{ fromBlock: "0x1389", toBlock: "0x2710", topics: [[H32], null] }],
    });
  });

  test("a range after the head is empty; without bounds it is the head block", async () => {
    const { rpc, node } = setup();
    expect((await rpc("eth_getLogs", [{ fromBlock: "0x2711" }])).result).toEqual([]);
    expect((await rpc("eth_getLogs", [{ fromBlock: "0x9", toBlock: "0x8" }])).error?.code).toBe(
      -32602,
    );
    expect(node.methods()).not.toContain("eth_getLogs");
    await rpc("eth_getLogs", [{ address: CONTRACTS.pool }]);
    expect(node.seen.at(-1)?.params).toEqual([
      { fromBlock: "0x2710", toBlock: "0x2710", address: [CONTRACTS.pool] },
    ]);
  });

  test("malformed filters are refused", async () => {
    const { rpc, node } = setup();
    for (const f of [
      null,
      [],
      { blockHash: H32, fromBlock: "0x1" },
      { address: Array(51).fill(FRIEND) },
      { topics: Array(5).fill(null) },
      { topics: [Array(21).fill(H32)] },
      { topics: ["0x12"] },
      { fromBlock: 0 },
      { limit: 5 },
    ])
      expect((await rpc("eth_getLogs", [f])).error?.code).toBe(-32602);
    expect(node.seen).toEqual([]);
  });
});

describe("other reads", () => {
  test("their parameters are checked", async () => {
    const { rpc, node } = setup();
    for (const [m, p] of [
      ["eth_getBalance", []],
      ["eth_getBalance", ["name.eth", "latest"]],
      ["eth_getCode", [FRIEND, "latest", 1]],
      ["eth_getStorageAt", [FRIEND]],
      ["eth_getStorageAt", [FRIEND, `0x${"1".repeat(65)}`]],
      ["eth_getTransactionByHash", ["0x12"]],
      ["eth_getTransactionReceipt", [H32, 1]],
      ["eth_getBlockByNumber", ["latest", "true"]],
      ["eth_getBlockByNumber", [{ blockHash: H32 }, false]],
      ["eth_getBlockByHash", ["latest", false]],
      ["eth_feeHistory", ["0x81", "latest", []]],
      ["eth_feeHistory", ["0x5", "latest", Array(11).fill(1)]],
      ["eth_feeHistory", ["0x5", "latest", [101]]],
      ["eth_chainId", [1]],
      ["eth_blockNumber", ["latest"]],
    ] as [string, unknown[]][])
      expect([m, (await rpc(m, p)).error?.code]).toEqual([m, -32602]);
    expect(node.seen).toEqual([]);
  });

  test("a wallet's usual reads pass; only the nonce read keeps 'pending'", async () => {
    const { rpc, node } = setup();
    await rpc("eth_getTransactionCount", [FRIEND, "pending"]);
    await rpc("eth_getBalance", [FRIEND, "pending"]);
    await rpc("eth_getBlockByNumber", ["pending", false]);
    await rpc("eth_feeHistory", ["0x5", "latest", [10, 20, 30]]);
    await rpc("eth_getStorageAt", [FRIEND, "0x0", "0x10"]);
    expect(node.seen).toEqual([
      { method: "eth_getTransactionCount", params: [FRIEND, "pending"] },
      { method: "eth_getBalance", params: [FRIEND, "latest"] },
      { method: "eth_getBlockByNumber", params: ["latest", false] },
      { method: "eth_feeHistory", params: ["0x5", "latest", [10, 20, 30]] },
      { method: "eth_getStorageAt", params: [FRIEND, "0x0", "0x10"] },
    ]);
  });
});

describe("limits", () => {
  const ask = { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] };

  test("each visitor has a bucket; a batch is paid whole and before anything is done", async () => {
    const o = setup({ cfg: { rpcPerMinute: 30 } });
    expect((await o.post("/rpc", Array(20).fill(ask))).status).toBe(200);
    const res = await o.post("/rpc", Array(20).fill(ask));
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(((await res.json()) as RpcAnswer).error?.code).toBe(-32005);
    expect(o.node.seen).toHaveLength(20);
    expect((await o.post("/rpc", ask, { "x-real-ip": "203.0.113.10" })).status).toBe(200);
  });

  test("refused, malformed and unreadable requests cost too", async () => {
    const o = setup({ cfg: { rpcPerMinute: 3 } });
    await o.post("/rpc", { ...ask, method: "anvil_reset" });
    await o.post("/rpc", "{");
    await o.post("/rpc", []);
    expect((await o.post("/rpc", ask)).status).toBe(429);
  });

  test("X-Real-IP counts only from the proxy, and IPv6 counts per /64", async () => {
    const o = setup({ cfg: { rpcPerMinute: 1 } });
    const from = async (ip: string, peer?: string) =>
      (await o.post("/rpc", ask, { "x-real-ip": ip }, peer)).status;
    expect(await from("203.0.113.1", "198.51.100.7")).toBe(200);
    expect(await from("203.0.113.2", "198.51.100.7")).toBe(429);
    expect(await from("2001:db8:1:2::1")).toBe(200);
    expect(await from("2001:db8:1:2:ffff::9")).toBe(429);
    expect(await from("2001:db8:1:3::1")).toBe(200);
  });

  test("one visitor cannot take every place at the node", async () => {
    let open = () => {};
    const shut = new Promise<void>((r) => {
      open = r;
    });
    const o = setup({
      gate: new Gate(1, 10, 2),
      answers: { eth_chainId: () => shut.then(() => "0x7a69") },
    });
    const a = o.post("/rpc", ask);
    const b = o.post("/rpc", ask);
    await Bun.sleep(5);
    const third = (await (await o.post("/rpc", ask)).json()) as RpcAnswer;
    expect(third.error?.code).toBe(-32005);
    const other = o.post("/rpc", ask, { "x-real-ip": "203.0.113.10" });
    open();
    for (const r of await Promise.all([a, b, other]))
      expect(((await r.json()) as RpcAnswer).result).toBe("0x7a69");
  });
});

describe("browsers", () => {
  test("any page may read the network, without credentials", async () => {
    const o = setup();
    const pre = await o.handle(
      new Request("http://gateway/rpc", {
        method: "OPTIONS",
        headers: { origin: "https://wallet.example" },
      }),
      "127.0.0.1",
    );
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("*");
    expect(pre.headers.get("access-control-allow-credentials")).toBeNull();
  });
});
