import { RateLimiter } from "@closari/api/limits";
import type { Logger } from "@closari/service";
import { type Address, getAddress, type Hex, type TransactionSerializable, toHex } from "viem";
import { generatePrivateKey, mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { DayCount } from "../src/day-count.ts";
import { RpcError } from "../src/errors.ts";
import type { RpcDeps } from "../src/rpc.ts";
import { createHandler, type FaucetLike } from "../src/server.ts";
import { type TargetContracts, Targets } from "../src/targets.ts";
import { Gate } from "../src/upstream.ts";

const at = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
export const CONTRACTS: TargetContracts = {
  factory: at(0xc001),
  pool: at(0xc002),
  oracle: at(0xc003),
  router: at(0xc004),
  staking: at(0xc005),
  usdg: at(0xc006),
  clsr: at(0xc007),
};
export const MARKET = at(0xc100);
/** A contract that is not Closari's to call: a price feed, say. */
export const FEED = at(0xc200);
export const FRIEND = at(0xe0a);

export const PUBLIC_PHRASE = "test test test test test test test test test test test junk";
export const publicAccount = (i: number) => mnemonicToAccount(PUBLIC_PHRASE, { addressIndex: i });
export const visitor = privateKeyToAccount(generatePrivateKey());

export type Seen = { method: string; params: unknown[] };
type Answers = Record<string, unknown | ((params: unknown[]) => unknown)>;

/** A stand-in node that writes down what reaches it. */
export function fakeNode(answers: Answers = {}) {
  const seen: Seen[] = [];
  const all: Answers = {
    eth_chainId: "0x7a69",
    net_version: "31337",
    eth_blockNumber: toHex(10_000),
    eth_getTransactionCount: "0x0",
    eth_getBalance: toHex(10n ** 17n),
    eth_getCode: ([a]: unknown[]) =>
      [MARKET, FEED].some((c) => c.toLowerCase() === String(a).toLowerCase()) ? "0x6000" : "0x",
    eth_call: ([c]: unknown[]) =>
      toHex((c as { data: string }).data.endsWith(MARKET.slice(2).toLowerCase()) ? 1 : 0, {
        size: 32,
      }),
    eth_sendRawTransaction: toHex(7, { size: 32 }),
    ...answers,
  };
  return {
    seen,
    methods: () => seen.map((s) => s.method),
    async request(method: string, params: unknown[]): Promise<unknown> {
      seen.push({ method, params });
      const a = all[method];
      const v = typeof a === "function" ? (a as (p: unknown[]) => unknown)(params) : a;
      if (v instanceof RpcError) throw v;
      return v === undefined ? "0x1" : v;
    },
  };
}
export type FakeNode = ReturnType<typeof fakeNode>;

export const ORIGIN = "https://site.example";
export type Logged = { level: string; msg: string; fields?: Record<string, unknown> };

export function setup(
  o: {
    answers?: Answers;
    cfg?: Partial<RpcDeps["cfg"]>;
    faucet?: FaucetLike | null;
    gate?: Gate;
    now?: () => number;
  } = {},
) {
  const node = fakeNode(o.answers);
  const logged: Logged[] = [];
  const log: Logger = (level, msg, fields) => void logged.push({ level, msg, fields });
  const now = o.now ?? (() => 1_000_000);
  const limiter = new RateLimiter(now);
  const cfg = {
    rpcPerMinute: 600,
    sendPerMinute: 20,
    sendPerMinuteTotal: 120,
    sendPerDay: 300,
    sendPerDayTotal: 20_000,
    logRangeMax: 5_000,
    maxTxGas: 3_000_000n,
    trustedProxyCidrs: ["127.0.0.1/32"],
    siteOrigins: [ORIGIN],
    ...o.cfg,
  };
  const handle = createHandler({
    cfg,
    limiter,
    log,
    faucet: o.faucet ?? null,
    rpc: {
      cfg,
      node,
      limiter,
      days: new DayCount(now),
      log,
      now,
      gate: o.gate ?? new Gate(6),
      targets: new Targets(CONTRACTS, node),
    },
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}, peer = PROXY) =>
    handle(
      new Request(`http://gateway${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-real-ip": "203.0.113.9", ...headers },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
      peer,
    );
  /** One JSON-RPC call; the parsed answer. */
  const rpc = async (method: string, params: unknown = [], headers?: Record<string, string>) =>
    (await (
      await post("/rpc", { jsonrpc: "2.0", id: 1, method, params }, headers)
    ).json()) as RpcAnswer;
  return { handle, post, rpc, node, logged };
}
export const PROXY = "127.0.0.1";
export type RpcAnswer = {
  jsonrpc: string;
  id: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: string };
};

const FEES = { maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n };
export type Signer = {
  signTransaction(t: TransactionSerializable): Promise<Hex>;
};
/** A signed transaction to a market, unless told otherwise. */
export function signed(over: Partial<TransactionSerializable> = {}, by: Signer = visitor) {
  return by.signTransaction({
    type: "eip1559",
    chainId: 31_337,
    nonce: 0,
    gas: 200_000n,
    to: MARKET as Address,
    data: "0x12345678",
    ...FEES,
    ...over,
  } as TransactionSerializable);
}
