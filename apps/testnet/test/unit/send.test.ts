import { describe, expect, test } from "bun:test";
import { KNOWN_ACCOUNTS } from "@closari/service";
import {
  encodeFunctionData,
  type Hex,
  parseAbi,
  parseTransaction,
  serializeTransaction,
  toRlp,
} from "viem";
import {
  CONTRACTS,
  FEED,
  FRIEND,
  MARKET,
  publicAccount,
  setup,
  signed,
  visitor,
} from "../support.ts";

const usdg = parseAbi([
  "function transfer(address to, uint256 amount)",
  "function approve(address spender, uint256 amount)",
  "function transferFrom(address from, address to, uint256 amount)",
  "function mint(address to, uint256 amount)",
  "function setPaused(bool v)",
  "function setFrozen(address account, bool v)",
  "function setFacetRemoved(bool v)",
  "function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)",
]);
const Z32 = `0x${"11".repeat(32)}` as Hex;

/** Sends it and says what came of it; a refusal must never reach the node's send. */
async function trySend(raw: string, o = setup()) {
  const r = await o.rpc("eth_sendRawTransaction", [raw]);
  const sent = o.node.seen.filter((s) => s.method === "eth_sendRawTransaction");
  return { code: r.error?.code, message: r.error?.message ?? "", sent };
}
async function expectRefused(raw: string, why: RegExp, o = setup()) {
  const r = await trySend(raw, o);
  expect([r.code, r.sent.length]).toEqual([-32003, 0]);
  expect(r.message).toMatch(why);
}

describe("eth_sendRawTransaction", () => {
  test("a visitor's transaction to a market passes as it was signed, in each supported type", async () => {
    const fee = { maxFeePerGas: undefined, maxPriorityFeePerGas: undefined };
    for (const raw of [
      await signed(),
      await signed({ value: 5n, nonce: 3 }),
      await signed({ type: "legacy", gasPrice: 2_000_000_000n, ...fee } as never),
      await signed({
        type: "eip2930",
        gasPrice: 2_000_000_000n,
        accessList: [{ address: MARKET, storageKeys: [Z32] }],
        ...fee,
      } as never),
    ]) {
      const r = await trySend(raw);
      expect([r.code, r.message]).toEqual([undefined, ""]);
      expect(r.sent).toEqual([{ method: "eth_sendRawTransaction", params: [raw] }]);
    }
  });

  test("the ten public accounts are anvil's, and none may send", async () => {
    expect(KNOWN_ACCOUNTS).toHaveLength(10);
    for (const [i, a] of KNOWN_ACCOUNTS.entries()) {
      expect(publicAccount(i).address).toBe(a);
      await expectRefused(await signed({}, publicAccount(i)), /everyone knows the key/);
      await expectRefused(
        await signed(
          {
            type: "legacy",
            gasPrice: 1n,
            maxFeePerGas: undefined,
            maxPriorityFeePerGas: undefined,
          } as never,
          publicAccount(i),
        ),
        /everyone knows the key/,
      );
    }
  });

  test("an approval signed by a public account cannot ride in a visitor's transaction", async () => {
    const data = encodeFunctionData({
      abi: usdg,
      functionName: "permit",
      args: [KNOWN_ACCOUNTS[0] as Hex, visitor.address, 1n, 2n, 27, Z32, Z32],
    });
    // The pool's shares take signed approvals as well, and public account 0 holds the opening ones.
    for (const to of [CONTRACTS.pool, CONTRACTS.usdg, CONTRACTS.clsr, MARKET])
      await expectRefused(await signed({ to, data }), /names an account/);
  });

  test("EIP-7702 authorisations are refused, whoever signed them", async () => {
    for (const by of [publicAccount(0), visitor]) {
      const authorization = await by.signAuthorization?.({
        address: CONTRACTS.pool,
        chainId: 31_337,
        nonce: 0,
      });
      await expectRefused(
        await signed({ type: "eip7702", authorizationList: [authorization] } as never),
        /EIP-7702/,
      );
    }
  });

  test("another chain, or none, is refused", async () => {
    await expectRefused(await signed({ chainId: 1 }), /chain 31337/);
    await expectRefused(await signed({ chainId: 4663 }), /chain 31337/);
    const old = await signed({
      type: "legacy",
      chainId: undefined,
      gasPrice: 1n,
      maxFeePerGas: undefined,
      maxPriorityFeePerGas: undefined,
    } as never);
    await expectRefused(old, /chain 31337/);
  });

  test("the gas limit and the length are bounded", async () => {
    expect((await trySend(await signed({ gas: 3_000_000n }))).code).toBeUndefined();
    await expectRefused(await signed({ gas: 3_000_001n }), /gas limit/);
    await expectRefused(await signed({ data: `0x${"00".repeat(2_048)}` }), /too long/);
  });

  test("no contract can be deployed", async () => {
    await expectRefused(await signed({ to: undefined, data: "0x6000" }), /deployed/);
    await expectRefused(await signed({ to: null, data: "0x6000" }), /deployed/);
    const o = setup({
      answers: { eth_getCode: "0x6000", eth_call: `0x${"0".repeat(64)}` },
    });
    await expectRefused(
      await signed({ to: "0x4e59b44847b379578588920cA78FbF26c0B4956C" }),
      /only Closari/,
      o,
    );
  });

  test("the test USDG's switches and mint are closed, its ordinary calls are open", async () => {
    const enc = (functionName: string, args: unknown[]) =>
      encodeFunctionData({ abi: usdg, functionName, args } as never) as Hex;
    const to = CONTRACTS.usdg;
    for (const data of [
      enc("mint", [visitor.address, 1n]),
      enc("setPaused", [true]),
      enc("setFrozen", [CONTRACTS.pool, true]),
      enc("setFacetRemoved", [true]),
      "0x" as Hex,
      "0xa9059c" as Hex,
    ])
      await expectRefused(await signed({ to, data }), /test USDG/);
    for (const data of [
      enc("transfer", [FRIEND, 1n]),
      enc("approve", [MARKET, 1n]),
      enc("transferFrom", [FRIEND, visitor.address, 1n]),
    ])
      expect((await trySend(await signed({ to, data }))).code).toBeUndefined();
  });

  test("other contracts are closed; a plain transfer is open and carries no data", async () => {
    await expectRefused(await signed({ to: FEED }), /only Closari/);
    expect((await trySend(await signed({ to: FRIEND, data: "0x", value: 1n }))).code).toBe(
      undefined,
    );
    await expectRefused(await signed({ to: FRIEND, data: "0x00", value: 1n }), /no data/);
    for (const to of [CONTRACTS.factory, CONTRACTS.pool, CONTRACTS.router, CONTRACTS.staking])
      expect((await trySend(await signed({ to }))).code).toBeUndefined();
  });

  test("a nonce far ahead is refused", async () => {
    const o = () => setup({ answers: { eth_getTransactionCount: "0x5" } });
    expect((await trySend(await signed({ nonce: 13 }), o())).code).toBeUndefined();
    await expectRefused(await signed({ nonce: 14 }), /nonce/, o());
  });

  test("bytes with a second reading are refused", async () => {
    const raw = await signed();
    await expectRefused(`${raw}00`, /cannot be read|standard form/);
    await expectRefused(raw.slice(0, -2), /cannot be read|standard form/);
    // The same fields with a nonce written as 0x00, which another reader may take for something else.
    const tx = parseTransaction(raw) as ReturnType<typeof parseTransaction> & { r: Hex; s: Hex };
    const loose = `0x02${toRlp([
      "0x7a69",
      "0x00",
      "0x3b9aca00",
      "0x77359400",
      "0x030d40",
      MARKET,
      "0x",
      "0x12345678",
      [],
      tx.yParity ? "0x01" : "0x",
      tx.r,
      tx.s,
    ]).slice(2)}`;
    await expectRefused(loose, /cannot be read|standard form/);
  });

  test("unsigned, empty and unknown forms are refused", async () => {
    await expectRefused(
      serializeTransaction({
        type: "eip1559",
        chainId: 31_337,
        to: MARKET,
        gas: 21_000n,
        maxFeePerGas: 1n,
      }),
      /not signed|standard form/,
    );
    for (const raw of ["0x", "0x02", "0x03f000", "0x05c0", "0x7fc0", "0xc0"])
      await expectRefused(raw, /type|cannot be read|standard form/);
    const o = setup();
    for (const p of [[], ["zz"], ["0x1"], [1], [await signed(), {}], [[await signed()]]])
      expect((await o.rpc("eth_sendRawTransaction", p)).error?.code).toBe(-32602);
    expect(o.node.seen).toEqual([]);
  });

  test("each visitor has a limit for sends, and all together have one", async () => {
    const call = async (over = {}) => ({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_sendRawTransaction",
      params: [await signed(over)],
    });
    const o = setup({ cfg: { sendPerMinute: 2, sendPerMinuteTotal: 3 } });
    const from = async (ip: string, over = {}) => {
      const r = await o.post("/rpc", await call(over), { "x-real-ip": ip });
      const body = (await r.json()) as { error?: { code: number } };
      return [r.status, body.error?.code ?? "sent"];
    };
    // Junk uses up its sender's own limit only.
    for (const ip of ["203.0.113.5", "203.0.113.6", "203.0.113.7", "203.0.113.8"])
      expect(await from(ip, { gas: 3_000_001n })).toEqual([200, -32003]);
    expect(await from("203.0.113.1")).toEqual([200, "sent"]);
    expect(await from("203.0.113.1")).toEqual([200, "sent"]);
    expect(await from("203.0.113.1")).toEqual([429, -32005]);
    expect(await from("203.0.113.2")).toEqual([200, "sent"]);
    expect(await from("203.0.113.3")).toEqual([200, -32005]);
    expect(o.node.seen.filter((s) => s.method === "eth_sendRawTransaction")).toHaveLength(3);
  });

  test("a day has a limit too, per visitor and over all; it opens again at midnight UTC", async () => {
    let now = Date.UTC(2026, 11, 22, 23, 50);
    const o = setup({ cfg: { sendPerDay: 2, sendPerDayTotal: 3 }, now: () => now });
    const raw = await signed();
    const call = { jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [raw] };
    const from = async (ip: string) => {
      const r = await o.post("/rpc", call, { "x-real-ip": ip });
      return ((await r.json()) as { error?: { message: string } }).error?.message ?? "sent";
    };
    expect([await from("203.0.113.1"), await from("203.0.113.1")]).toEqual(["sent", "sent"]);
    expect(await from("203.0.113.1")).toContain("This connection");
    expect(await from("203.0.113.2")).toBe("sent");
    expect(await from("203.0.113.3")).toContain("Come back tomorrow");
    now += 600_000;
    expect([await from("203.0.113.1"), await from("203.0.113.3")]).toEqual(["sent", "sent"]);
  });

  test("a sender who cannot pay is refused before the node sees the transaction", async () => {
    // 200,000 gas at 2 gwei, and a value.
    const cost = 200_000n * 2_000_000_000n + 5n;
    const raw = await signed({ value: 5n });
    const with_ = (wei: bigint) => setup({ answers: { eth_getBalance: `0x${wei.toString(16)}` } });
    await expectRefused(raw, /insufficient funds/, with_(cost - 1n));
    expect((await trySend(raw, with_(cost))).code).toBeUndefined();
  });

  test("the market question is asked once per market", async () => {
    const o = setup();
    await trySend(await signed(), o);
    await trySend(await signed(), o);
    expect(o.node.seen.filter((s) => s.method === "eth_call")).toHaveLength(1);
  });
});
