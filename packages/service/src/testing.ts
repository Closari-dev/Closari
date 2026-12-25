// For tests only: an RPC of a chain on which nothing has happened yet. It knows the addresses that the services read at their
// start; every other call answers zeros, and there is no event. Good enough for the real services to start and run.
import {
  clsrStakingAbi,
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  lMSRMarketAbi,
  marketFactoryAbi,
  settlementOracleAbi,
  stockTokenAllowListAbi,
  timelock,
} from "@closari/core";
import {
  type Abi,
  type AbiFunction,
  type AbiParameter,
  type Address,
  decodeFunctionData,
  encodeAbiParameters,
  getAbiItem,
  type Hex,
  numberToHex,
} from "viem";

export const contractAt = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
/** The address that each of these getters answers, whoever is asked. */
const NAMED: Record<string, Address> = {
  calendar: contractAt(0xc1),
  allowList: contractAt(0xc2),
  pool: contractAt(0xc3),
  oracle: contractAt(0xc4),
  router: contractAt(0xc5),
  staking: contractAt(0xc6),
  USDG: contractAt(0xc7),
  token: contractAt(0xc8),
  timelock: contractAt(0xc9),
};
const ABI = [
  ...marketFactoryAbi,
  ...exchangeCalendarAbi,
  ...stockTokenAllowListAbi,
  ...settlementOracleAbi,
  ...housePoolAbi,
  ...feeRouterAbi,
  ...clsrStakingAbi,
  ...lMSRMarketAbi,
  ...timelock.timelockAbi,
] as Abi;

export type FakeRpc = {
  url: string;
  chainId: number;
  /** The newest block and how many seconds ago it was made. */
  head: bigint;
  age: number;
  /** Seconds between two blocks; 0: `head` stays. */
  blockTime: number;
  balance: bigint;
  /** Whether there is code at any address, and whether old state is served. */
  deployed: boolean;
  archive: boolean;
  /** Whether the staking contract is deployed. On mainnet it comes long after the others. */
  staking: boolean;
  /** Answer HTTP 500 with the request's path, as some providers do. */
  broken: boolean;
  /** Take requests and never answer. */
  hangs: boolean;
  /** Every method asked. */
  asked: Set<string>;
  stop(): void;
};

type Request = { id: number; method: string; params?: unknown[] };

/** A value of an ABI type that says "nothing". */
function zero(p: AbiParameter): unknown {
  const array = /^(.*)\[(\d*)\]$/.exec(p.type);
  if (array)
    return Array.from({ length: Number(array[2] || 0) }, () =>
      zero({ ...p, type: array[1] ?? "" }),
    );
  if (p.type === "tuple") {
    const parts = (p as { components?: AbiParameter[] }).components ?? [];
    return Object.fromEntries(parts.map((c) => [c.name, zero(c)]));
  }
  if (p.type === "bool") return false;
  if (p.type === "string") return "";
  if (p.type === "bytes") return "0x";
  if (p.type === "address") return contractAt(0);
  const bytes = /^bytes(\d+)$/.exec(p.type);
  return bytes ? `0x${"00".repeat(Number(bytes[1]))}` : 0n;
}
const hashOf = (n: bigint) => `0x${(n + 1n).toString(16).padStart(64, "0")}`;

/** `path`: what stands behind the host in its URL, where a provider's key would be. */
export function fakeRpc(o: { path?: string; hostname?: string; port?: number } = {}): FakeRpc {
  const started = Date.now();
  const rpc: FakeRpc = {
    url: "",
    chainId: 4663,
    head: 1_000n,
    age: 1,
    blockTime: 0,
    balance: 10n ** 18n,
    deployed: true,
    archive: true,
    staking: true,
    broken: false,
    hangs: false,
    asked: new Set(),
    stop: () => server.stop(true),
  };
  const head = () =>
    rpc.head +
    BigInt(rpc.blockTime ? Math.floor((Date.now() - started) / 1_000 / rpc.blockTime) : 0);
  /** With a block time each block keeps its time; without one the head is always `age` seconds old. */
  const timeOf = (n: bigint) =>
    rpc.blockTime
      ? Math.floor(started / 1_000) - rpc.age + Number(n - rpc.head) * rpc.blockTime
      : Math.floor(Date.now() / 1_000) - rpc.age - Number(rpc.head - n);
  const result = ({ method, params = [] }: Request): unknown => {
    rpc.asked.add(method);
    switch (method) {
      case "eth_chainId":
        return numberToHex(rpc.chainId);
      case "eth_blockNumber":
        return numberToHex(head());
      case "eth_getBlockByNumber": {
        const n = /^0x/.test(String(params[0])) ? BigInt(params[0] as Hex) : head();
        if (n > head()) return null;
        return {
          number: numberToHex(n),
          timestamp: numberToHex(timeOf(n)),
          hash: hashOf(n),
          parentHash: hashOf(n - 1n),
          baseFeePerGas: "0x1",
          transactions: [],
        };
      }
      case "eth_getLogs":
        return [];
      case "eth_getTransactionCount":
        return "0x0";
      case "eth_gasPrice":
      case "eth_maxPriorityFeePerGas":
        return "0x1";
      case "eth_getCode":
        if (!rpc.staking && String(params[0]).toLowerCase() === NAMED.staking) return "0x";
        return rpc.deployed ? "0x60" : "0x";
      case "eth_getBalance":
        if (params[1] !== "latest" && !rpc.archive) throw new Error("missing trie node");
        return numberToHex(rpc.balance);
      case "eth_call": {
        const { data, to } = params[0] as { data: Hex; to?: string };
        // As a node does it: a call to an address without code succeeds and gives nothing.
        if (!rpc.staking && to?.toLowerCase() === NAMED.staking) return "0x";
        const { functionName } = decodeFunctionData({ abi: ABI, data });
        const { outputs } = getAbiItem({ abi: ABI, name: functionName }) as AbiFunction;
        const named = NAMED[functionName];
        return encodeAbiParameters(outputs, named ? [named] : outputs.map(zero));
      }
      default:
        throw new Error(`the fake RPC does not serve ${method}`);
    }
  };
  const reply = (r: Request) => {
    try {
      return { jsonrpc: "2.0", id: r.id, result: result(r) };
    } catch (e) {
      return { jsonrpc: "2.0", id: r.id, error: { code: -32000, message: (e as Error).message } };
    }
  };
  const server = Bun.serve({
    port: o.port ?? 0,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    fetch: async (req) => {
      if (rpc.hangs) await new Promise(() => {});
      if (rpc.broken) return new Response(`no ${new URL(req.url).pathname} here`, { status: 500 });
      const body = (await req.json()) as Request | Request[];
      return Response.json(Array.isArray(body) ? body.map(reply) : reply(body));
    },
  });
  rpc.url = `http://${o.hostname ?? "127.0.0.1"}:${server.port}${o.path ?? ""}`;
  return rpc;
}
