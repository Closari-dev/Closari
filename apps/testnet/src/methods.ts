// The methods a visitor may call, and the exact parameters each may carry. What goes to the node is built here from
// checked values; nothing a visitor sent is passed on as it came. A method that is not in this list does not exist.
import type { Address, Hex } from "viem";
import { badParams } from "./errors.ts";

/** Gas one eth_call may use, whatever it asks for: anvil itself sets no limit on the figure in the request. */
export const CALL_GAS = 10_000_000n;
/** Longest call data of a read, in bytes. */
const CALL_DATA_MAX = 24_576;
const LOG_ADDRESSES_MAX = 50;
const LOG_TOPIC_OPTIONS_MAX = 20;
/** anvil's CREATE2 deployer runs whatever code it is given: with it, a read would run any program. */
export const CREATE2_DEPLOYER = "0x4e59b44847b379578588920ca78fbf26c0b4956c";

export const CLIENT_VERSION = "Closari test network";

export type LogRange = { from: "head" | bigint; to: "head" | bigint };
export type LogRequest = {
  blockHash?: Hex;
  range: LogRange;
  address?: Address[];
  topics?: (Hex | Hex[] | null)[];
};
/** What to do for one checked request. */
export type Plan =
  | { kind: "local"; result: unknown }
  | { kind: "forward"; params: unknown[] }
  | { kind: "logs"; request: LogRequest }
  | { kind: "send"; raw: Hex };
export type Limits = { maxTxGas: bigint };
type Spec = { cost: number; plan(p: readonly unknown[], l: Limits): Plan };

const HASH = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const QUANTITY = /^0x[0-9a-fA-F]{1,64}$/;
const BLOCK_NUMBER = /^0x[0-9a-fA-F]{1,13}$/;
const DATA = /^0x(?:[0-9a-fA-F]{2})*$/;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function hash(v: unknown, name: string): Hex {
  if (typeof v !== "string" || !HASH.test(v)) throw badParams(`${name} must be 32 bytes of hex`);
  return v as Hex;
}
function address(v: unknown, name: string): Address {
  if (typeof v !== "string" || !ADDRESS.test(v)) throw badParams(`${name} must be an address`);
  return v as Address;
}
function quantity(v: unknown, name: string, re = QUANTITY): bigint {
  if (typeof v !== "string" || !re.test(v)) throw badParams(`${name} must be a hex number`);
  return BigInt(v);
}
const hex = (n: bigint): Hex => `0x${n.toString(16)}`;

/**
 * A block parameter. "pending" becomes "latest": building a pending block runs every waiting transaction again.
 */
function block(v: unknown): unknown {
  if (v === undefined || v === null || v === "latest" || v === "pending") return "latest";
  if (v === "earliest" || v === "safe" || v === "finalized") return v;
  if (isObject(v)) {
    const keys = Object.keys(v);
    if (keys.length === 1 && keys[0] === "blockHash")
      return { blockHash: hash(v.blockHash, "blockHash") };
    if (keys.length === 1 && keys[0] === "blockNumber")
      return hex(quantity(v.blockNumber, "blockNumber", BLOCK_NUMBER));
    throw badParams("the block must be a number, a tag, a blockHash or a blockNumber");
  }
  return hex(quantity(v, "the block", BLOCK_NUMBER));
}

function arity(p: readonly unknown[], min: number, max: number): void {
  if (p.length < min || p.length > max)
    throw badParams(`expected ${min === max ? min : `${min} to ${max}`}`);
}

const CALL_FIELDS = new Set(["from", "to", "data", "input", "value", "gas"]);
/** Fields wallets add that change nothing about a simulation. They are dropped: with a fee set, the node would ask the
 *  caller for the money of the whole gas limit. */
const IGNORED_FIELDS = new Set([
  "gasPrice",
  "maxFeePerGas",
  "maxPriorityFeePerGas",
  "nonce",
  "type",
  "chainId",
]);

/** The call of eth_call and eth_estimateGas: an existing contract, bounded data, and always a gas limit. */
function call(v: unknown, gasMax: bigint): Record<string, string> {
  if (!isObject(v)) throw badParams("the call must be an object");
  for (const k of Object.keys(v))
    if (!CALL_FIELDS.has(k) && !IGNORED_FIELDS.has(k))
      throw badParams("the call has a field that is not supported");
  const to = address(v.to, "to");
  if (to.toLowerCase() === CREATE2_DEPLOYER) throw badParams("this contract cannot be called");
  const out: Record<string, string> = { to };
  if (v.from !== undefined && v.from !== null) out.from = address(v.from, "from");
  const data = v.data ?? v.input;
  if (v.data != null && v.input != null && v.data !== v.input)
    throw badParams("data and input differ");
  if (data !== undefined && data !== null) {
    if (typeof data !== "string" || !DATA.test(data)) throw badParams("data must be hex");
    if (data.length > 2 + 2 * CALL_DATA_MAX) throw badParams("data is too long");
    out.data = data;
  }
  if (v.value !== undefined && v.value !== null) out.value = hex(quantity(v.value, "value"));
  const gas = v.gas === undefined || v.gas === null ? gasMax : quantity(v.gas, "gas");
  out.gas = hex(gas < gasMax ? gas : gasMax);
  return out;
}

function callPlan(gasMax: (l: Limits) => bigint): Spec["plan"] {
  return (p, l) => {
    // Parameters after the block are state and block overrides.
    if (p.length > 2) throw badParams("state and block overrides are not supported");
    arity(p, 1, 2);
    return { kind: "forward", params: [call(p[0], gasMax(l)), block(p[1])] };
  };
}

function logBound(v: unknown, name: string): "head" | bigint {
  if (v === undefined || v === null) return "head";
  if (v === "latest" || v === "pending" || v === "safe" || v === "finalized") return "head";
  if (v === "earliest") return 0n;
  return quantity(v, name, BLOCK_NUMBER);
}

const LOG_FIELDS = new Set(["fromBlock", "toBlock", "blockHash", "address", "topics"]);

function logs(v: unknown): LogRequest {
  if (!isObject(v)) throw badParams("the filter must be an object");
  for (const k of Object.keys(v))
    if (!LOG_FIELDS.has(k)) throw badParams("the filter has a field that is not supported");
  const out: LogRequest = {
    range: { from: logBound(v.fromBlock, "fromBlock"), to: logBound(v.toBlock, "toBlock") },
  };
  if (v.blockHash !== undefined && v.blockHash !== null) {
    if (v.fromBlock != null || v.toBlock != null)
      throw badParams("blockHash cannot stand beside fromBlock or toBlock");
    out.blockHash = hash(v.blockHash, "blockHash");
  }
  if (v.address !== undefined && v.address !== null) {
    const list = Array.isArray(v.address) ? v.address : [v.address];
    if (list.length > LOG_ADDRESSES_MAX) throw badParams("too many addresses");
    out.address = list.map((a) => address(a, "address"));
  }
  if (v.topics !== undefined && v.topics !== null) {
    if (!Array.isArray(v.topics) || v.topics.length > 4)
      throw badParams("topics must be a list of at most 4");
    out.topics = v.topics.map((t) => {
      if (t === null) return null;
      if (!Array.isArray(t)) return hash(t, "a topic");
      if (t.length > LOG_TOPIC_OPTIONS_MAX) throw badParams("too many topics");
      return t.map((x) => hash(x, "a topic"));
    });
  }
  return out;
}

const none: Spec["plan"] = (p) => {
  arity(p, 0, 0);
  return { kind: "forward", params: [] };
};
const byHash: Spec["plan"] = (p) => {
  arity(p, 1, 1);
  return { kind: "forward", params: [hash(p[0], "the hash")] };
};
const accountAt: Spec["plan"] = (p) => {
  arity(p, 1, 2);
  return { kind: "forward", params: [address(p[0], "the account"), block(p[1])] };
};
function flag(v: unknown): boolean {
  if (v === undefined) return false;
  if (typeof v !== "boolean") throw badParams("the second value must be true or false");
  return v;
}

/** A Map, so that names such as "constructor" are unknown methods too. The match is exact, letter case included. */
export const METHODS: ReadonlyMap<string, Spec> = new Map<string, Spec>([
  ["eth_chainId", { cost: 1, plan: none }],
  ["net_version", { cost: 1, plan: none }],
  [
    "web3_clientVersion",
    {
      cost: 1,
      plan: (p) => {
        arity(p, 0, 0);
        return { kind: "local", result: CLIENT_VERSION };
      },
    },
  ],
  ["eth_blockNumber", { cost: 1, plan: none }],
  [
    "eth_getBlockByNumber",
    {
      cost: 2,
      plan: (p) => {
        arity(p, 1, 2);
        const at = block(p[0]);
        if (typeof at !== "string") throw badParams("the block must be a number or a tag");
        return { kind: "forward", params: [at, flag(p[1])] };
      },
    },
  ],
  [
    "eth_getBlockByHash",
    {
      cost: 2,
      plan: (p) => {
        arity(p, 1, 2);
        return { kind: "forward", params: [hash(p[0], "the block hash"), flag(p[1])] };
      },
    },
  ],
  ["eth_call", { cost: 2, plan: callPlan(() => CALL_GAS) }],
  // An estimate runs the call many times over; nothing above the limit of a transaction could be sent anyway.
  ["eth_estimateGas", { cost: 5, plan: callPlan((l) => l.maxTxGas) }],
  ["eth_gasPrice", { cost: 1, plan: none }],
  ["eth_maxPriorityFeePerGas", { cost: 1, plan: none }],
  [
    "eth_feeHistory",
    {
      cost: 2,
      plan: (p) => {
        arity(p, 2, 3);
        const count = typeof p[0] === "number" ? p[0] : Number(quantity(p[0], "the block count"));
        if (!Number.isInteger(count) || count < 1 || count > 128)
          throw badParams("the block count must be 1 to 128");
        const at = block(p[1]);
        if (typeof at !== "string") throw badParams("the block must be a number or a tag");
        const q = p[2] ?? [];
        if (
          !Array.isArray(q) ||
          q.length > 10 ||
          q.some((x) => typeof x !== "number" || !(x >= 0 && x <= 100))
        )
          throw badParams("the percentiles must be at most 10 numbers from 0 to 100");
        return { kind: "forward", params: [hex(BigInt(count)), at, q] };
      },
    },
  ],
  ["eth_getBalance", { cost: 1, plan: accountAt }],
  ["eth_getCode", { cost: 1, plan: accountAt }],
  [
    "eth_getStorageAt",
    {
      cost: 1,
      plan: (p) => {
        arity(p, 2, 3);
        const slot = hex(quantity(p[1], "the slot"));
        return { kind: "forward", params: [address(p[0], "the account"), slot, block(p[2])] };
      },
    },
  ],
  [
    "eth_getTransactionCount",
    {
      cost: 1,
      plan: (p) => {
        arity(p, 1, 2);
        // The one read where "pending" matters (a wallet's next nonce), and the node answers it from its queue.
        const at = p[1] === "pending" ? "pending" : block(p[1]);
        return { kind: "forward", params: [address(p[0], "the account"), at] };
      },
    },
  ],
  ["eth_getTransactionByHash", { cost: 1, plan: byHash }],
  ["eth_getTransactionReceipt", { cost: 1, plan: byHash }],
  [
    "eth_getLogs",
    {
      cost: 10,
      plan: (p) => {
        arity(p, 1, 1);
        return { kind: "logs", request: logs(p[0]) };
      },
    },
  ],
  [
    "eth_sendRawTransaction",
    {
      cost: 5,
      plan: (p) => {
        arity(p, 1, 1);
        if (typeof p[0] !== "string" || !DATA.test(p[0]))
          throw badParams("the transaction must be hex");
        return { kind: "send", raw: p[0].toLowerCase() as Hex };
      },
    },
  ],
]);
