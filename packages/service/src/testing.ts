// For tests only: an RPC with nothing behind it but the addresses that the services read at their start.
import {
  clsrStakingAbi,
  feeRouterAbi,
  housePoolAbi,
  lMSRMarketAbi,
  marketFactoryAbi,
} from "@closari/core";
import {
  type Abi,
  type AbiFunction,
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
};
const ABI = [
  ...marketFactoryAbi,
  ...housePoolAbi,
  ...feeRouterAbi,
  ...clsrStakingAbi,
  ...lMSRMarketAbi,
] as Abi;

export type FakeRpc = {
  url: string;
  chainId: number;
  /** The newest block and how many seconds ago it was made. */
  head: bigint;
  age: number;
  balance: bigint;
  /** Whether there is code at any address, and whether old state is served. */
  deployed: boolean;
  archive: boolean;
  /** Answer HTTP 500 with the request's path, as some providers do. */
  broken: boolean;
  /** Take requests and never answer. */
  hangs: boolean;
  /** Every method asked. */
  asked: Set<string>;
  stop(): void;
};

type Request = { id: number; method: string; params?: unknown[] };

/** `path`: what stands behind the host in its URL, where a provider's key would be. */
export function fakeRpc(o: { path?: string; hostname?: string } = {}): FakeRpc {
  const rpc: FakeRpc = {
    url: "",
    chainId: 4663,
    head: 1_000n,
    age: 1,
    balance: 10n ** 18n,
    deployed: true,
    archive: true,
    broken: false,
    hangs: false,
    asked: new Set(),
    stop: () => server.stop(true),
  };
  const result = ({ method, params = [] }: Request): unknown => {
    rpc.asked.add(method);
    switch (method) {
      case "eth_chainId":
        return numberToHex(rpc.chainId);
      case "eth_blockNumber":
        return numberToHex(rpc.head);
      case "eth_getBlockByNumber":
        return {
          number: numberToHex(rpc.head),
          timestamp: numberToHex(Math.floor(Date.now() / 1_000) - rpc.age),
          hash: `0x${"ab".repeat(32)}`,
          transactions: [],
        };
      case "eth_getCode":
        return rpc.deployed ? "0x60" : "0x";
      case "eth_getBalance":
        if (params[1] !== "latest" && !rpc.archive) throw new Error("missing trie node");
        return numberToHex(rpc.balance);
      case "eth_call": {
        const { data } = params[0] as { data: Hex };
        const { functionName } = decodeFunctionData({ abi: ABI, data });
        const { outputs } = getAbiItem({ abi: ABI, name: functionName }) as AbiFunction;
        const named = NAMED[functionName];
        if (!named) throw new Error(`the fake RPC does not know ${functionName}`);
        return encodeAbiParameters(outputs, [named]);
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
    port: 0,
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
